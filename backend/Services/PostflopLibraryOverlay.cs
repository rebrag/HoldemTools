// Services/PostflopLibraryOverlay.cs
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// Turns the shared solved-flops index blob into one viewer's library.
    ///
    /// The blob (piosolutions-index.json) is written only by the watcher and
    /// knows nothing about who requested a solve. The SolveJobs table does, so
    /// the per-viewer view is computed here on read:
    ///
    ///   - boards solved from a hand history are labelled and carry the id of
    ///     the hand, so the library can preview and link back to it;
    ///   - boards solved from a tree built on /solver are labelled and carry
    ///     the name their author gave them;
    ///   - hand-history and standalone boards belonging to *other* users are
    ///     dropped - a hand's manifest carries real names, stacks and hole
    ///     cards, and a custom tree is its author's own work, not a library
    ///     entry;
    ///   - boards the viewer has hidden are dropped.
    ///
    /// Ownership is matched on the job row's coordinates, which are set when
    /// the row is inserted (GameTreesController), so a private board is
    /// private from the moment any of it is published.
    ///
    /// Entries are mutated in place as JsonNodes rather than mapped onto a DTO,
    /// so a field the watcher adds tomorrow reaches the client without a change
    /// here. DB-only (no ADLS), so tests can drive it directly.
    /// </summary>
    public static class PostflopLibraryOverlay
    {
        private static string Key(string stacks, string nodeName, string board) =>
            $"{stacks}\0{nodeName}\0{board}";

        private static string Str(JsonObject o, string prop) =>
            o[prop]?.GetValue<string>() ?? "";

        /// <summary>Board coordinates -> the private solve that produced them.</summary>
        private sealed record PrivateSolve(Guid JobId, string UserId, string Kind, int? HandHistoryId, string? Label);

        /// <summary>
        /// The user a board belongs to when it is private, or null for a board
        /// anybody may read (a sim's, or one with no job row at all).
        ///
        /// The rule <see cref="ApplyAsync"/> lists by, for one board: a job
        /// that is not a shared sim solve owns the coordinates it was inserted
        /// with, and the newest such job wins. It is what an endpoint that
        /// reads a board by its coordinates asks before it answers
        /// (Services/Explain), since knowing a board's name is not owning it.
        /// </summary>
        public static async Task<string?> PrivateOwnerAsync(
            AppDbContext db, string stacks, string nodeName, string board)
        {
            var jobs = await db.SolveJobs.AsNoTracking()
                .Where(j => (j.HasSeatMeta || j.Kind != SolveJobKind.Sim) &&
                            j.ResultStacks == stacks &&
                            j.ResultNodeName == nodeName &&
                            j.Board == board)
                .Select(j => new { j.UserId, j.CreatedAtUtc, j.ResultStacks, j.ResultNodeName, j.Board })
                .ToListAsync();

            // The database's collation may match names that differ in case;
            // ApplyAsync compares ordinally, so this does too.
            return jobs
                .Where(j => Key(j.ResultStacks!, j.ResultNodeName!, j.Board!) == Key(stacks, nodeName, board))
                .OrderBy(j => j.CreatedAtUtc)
                .LastOrDefault()?.UserId;
        }

        public static async Task<JsonNode> ApplyAsync(AppDbContext db, string uid, string rawIndexJson)
        {
            var root = JsonNode.Parse(rawIndexJson) as JsonObject ?? new JsonObject();
            if (root["entries"] is not JsonArray entries)
                return root;

            // Every private board, whoever owns it: anything that is not a
            // shared sim solve. HasSeatMeta is checked beside Kind on purpose:
            // a hand-history row written by an API build from before the Kind
            // column (during a rollout, after the migration) carries the
            // column's default, 'sim', and must not list publicly for that.
            // Only jobs with coordinates can be matched to an entry.
            var jobs = await db.SolveJobs.AsNoTracking()
                .Where(j => (j.HasSeatMeta || j.Kind != SolveJobKind.Sim) &&
                            j.ResultStacks != null &&
                            j.ResultNodeName != null &&
                            j.Board != null)
                .OrderBy(j => j.CreatedAtUtc)
                .Select(j => new
                {
                    j.Id,
                    j.UserId,
                    j.Kind,
                    j.HandHistoryId,
                    j.Label,
                    j.ResultStacks,
                    j.ResultNodeName,
                    j.Board
                })
                .ToListAsync();

            // Ascending order above means the newest re-solve of the same board
            // wins, which is the one whose manifest is actually published.
            var privateSolves = new Dictionary<string, PrivateSolve>(StringComparer.Ordinal);
            foreach (var j in jobs)
                privateSolves[Key(j.ResultStacks!, j.ResultNodeName!, j.Board!)] =
                    new PrivateSolve(j.Id, j.UserId, j.Kind, j.HandHistoryId, j.Label);

            var hidden = (await db.HiddenSolutions.AsNoTracking()
                    .Where(h => h.UserId == uid)
                    .Select(h => new { h.Stacks, h.NodeName, h.Board })
                    .ToListAsync())
                .Select(h => Key(h.Stacks, h.NodeName, h.Board))
                .ToHashSet(StringComparer.Ordinal);

            // Backwards so removals don't shift the indices still to be visited.
            for (int i = entries.Count - 1; i >= 0; i--)
            {
                if (entries[i] is not JsonObject entry)
                {
                    entries.RemoveAt(i);
                    continue;
                }

                var key = Key(Str(entry, "stacks"), Str(entry, "node_name"), Str(entry, "board"));

                if (hidden.Contains(key))
                {
                    entries.RemoveAt(i);
                    continue;
                }

                if (privateSolves.TryGetValue(key, out var solve))
                {
                    if (!string.Equals(solve.UserId, uid, StringComparison.Ordinal))
                    {
                        entries.RemoveAt(i);
                        continue;
                    }

                    entry["solve_job_id"] = solve.JobId.ToString();
                    if (solve.Kind == SolveJobKind.Standalone)
                    {
                        entry["source"] = "standalone";
                        entry["label"] = solve.Label;
                    }
                    else
                    {
                        entry["source"] = "handHistory";
                        entry["hand_history_id"] = solve.HandHistoryId;
                    }
                }
                else
                {
                    // Includes hand-history solves queued before the SolveJobs
                    // table existed: no row, so no provenance to attach.
                    entry["source"] = "sim";
                }
            }

            return root;
        }
    }
}
