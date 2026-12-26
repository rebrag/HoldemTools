// Tests/SolverCapabilitiesTests.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// GET /api/solver/capabilities: the intersection of the engine's document,
    /// the worker's pipeline limits and the API's own, with the restricting
    /// layers named.
    ///
    /// The report these start from is NOT written here. It is
    /// watcher/tests/fixtures/capabilities_report.json: real `engine
    /// capabilities` output wrapped by the worker's own capabilities_report(),
    /// which a watcher test holds to that function. So the shape this API reads
    /// is the shape the worker sends, and a change on either side breaks a
    /// test on that side.
    /// </summary>
    public class SolverCapabilitiesTests
    {
        private const string ReportPath = "Fixtures/watcher/capabilities_report.json";
        private static readonly DateTimeOffset Now = new(2026, 11, 30, 12, 0, 0, TimeSpan.Zero);

        private static JsonObject Report() => (JsonObject)JsonNode.Parse(File.ReadAllText(ReportPath))!;

        // What the worker said about hold'em's streets until a tree could
        // start after the flop (2026-12-25), word for word.
        private const string FlopOnlyReason =
            "The worker publishes a flop with its turns and serves rivers on demand, so a tree has to start on the flop.";

        /// <summary>The report of a worker from before a hold'em turn or river.</summary>
        private static JsonObject FlopOnlyWorker()
        {
            var report = Report();
            var streets = (JsonObject)report["pipeline"]!["starting_streets"]!;
            streets["allowed"] = new JsonArray("flop");
            streets["reason"] = FlopOnlyReason;
            ((JsonObject)report["pipeline"]!["solve"]!["per_game"]!["nlhe"]!).Remove("per_street");
            return report;
        }

        private static SolverCapabilities.WorkerRow Row(
            JsonObject report, string id = "worker-1", int ageSeconds = 5, string solver = "htsolver") =>
            new(id, solver,
                new JsonObject
                {
                    ["engine"] = report["engine"]?.DeepClone(),
                    ["pipeline"] = report["pipeline"]?.DeepClone(),
                }.ToJsonString(),
                Now.AddSeconds(-ageSeconds));

        // As a caller the upload would take a Pot-Limit Omaha tree from: an
        // admin, or anyone once Solve:Plo:Enabled is on.
        private static SolverCapabilities.Response Build(params SolverCapabilities.WorkerRow[] rows) =>
            SolverCapabilities.Build(rows, Now, 300, SolveJobSolver.HtSolver);

        private static SolverCapabilities.GameOption Game(SolverCapabilities.Response r, string id) =>
            r.Games.Single(g => g.Id == id);

        private static SolverCapabilities.SeatOption Seats(SolverCapabilities.Response r, string game, int n) =>
            Game(r, game).Players.Single(p => p.Id == n.ToString());

        private static SolverCapabilities.Option Street(SolverCapabilities.Response r, string game, string s) =>
            Game(r, game).StartingStreets.Single(p => p.Id == s);

        // ------------------------------------------------------ today's answer

        [Fact]
        public void Today_HoldemIsHeadsUpFromAnyStreet_OrAFlopOfThree()
        {
            var r = Build(Row(Report()));

            Assert.True(r.Available);
            Assert.Null(r.UnavailableReason);
            Assert.Equal(1, r.Workers);
            Assert.Equal("htsolver", r.Solver);
            Assert.Equal("0.1.0", r.Engine!.Version);
            Assert.Equal(0.2, r.Solve!.TargetExploitablePct);
            Assert.Equal(1800, r.Solve.TimeoutSeconds);
            // A game solved to its own accuracy says so, and so does a street
            // of it: a PLO river ten times further than a flop, its turn less far.
            Assert.Equal(new[] { "nlhe", "plo" }, r.Solve.PerGame.Keys.OrderBy(k => k));
            var ploSolve = r.Solve.PerGame.Single(g => g.Key == "plo");
            // Hold'em's own entry is how its trees of three or more seats are
            // solved: a number of deals under a time budget, with no target.
            var multiway = r.Solve.PerGame["nlhe"].Multiway!;
            Assert.Null(r.Solve.PerGame["nlhe"].TargetExploitablePct);
            // ... and how far a heads-up tree that starts after the flop is
            // solved: further than a flop, each street to its own target.
            Assert.Equal(new[] { "turn", "river" }, r.Solve.PerGame["nlhe"].PerStreet.Keys);
            Assert.Equal(0.05, r.Solve.PerGame["nlhe"].PerStreet["turn"].TargetExploitablePct);
            Assert.Equal(0.02, r.Solve.PerGame["nlhe"].PerStreet["river"].TargetExploitablePct);
            Assert.Equal(3, multiway.MinSeats);
            Assert.True(multiway.Deals > 0);
            Assert.True(multiway.MaxSeconds > 0);
            Assert.Equal("sampled", multiway.Core);
            Assert.Equal("monker", multiway.Abstraction);
            // Omaha's trees of three or more seats: the same figures on its own buckets.
            Assert.Equal(multiway.Deals, ploSolve.Value.Multiway!.Deals);
            Assert.Equal("monker_plo", ploSolve.Value.Multiway.Abstraction);
            Assert.Equal(0.02, ploSolve.Value.TargetExploitablePct);
            Assert.Equal(new[] { "turn", "flop" }, ploSolve.Value.PerStreet.Keys);
            Assert.Equal(0.1, ploSolve.Value.PerStreet["turn"].TargetExploitablePct);
            // A PLO flop has no target: it runs a number of deals instead.
            Assert.Null(ploSolve.Value.PerStreet["flop"].TargetExploitablePct);
            Assert.Equal(1_000_000_000, ploSolve.Value.PerStreet["flop"].Deals);

            var nlhe = Game(r, "nlhe");
            Assert.True(nlhe.Enabled);
            Assert.Equal("No-Limit Hold'em", nlhe.Label);
            Assert.Empty(nlhe.RestrictedBy);

            Assert.True(Seats(r, "nlhe", 2).Enabled);
            Assert.Equal("Heads-up", Seats(r, "nlhe", 2).Label);
            Assert.True(Street(r, "nlhe", "flop").Enabled);
            // Heads-up, and three players: every layer carries a three-way
            // flop, from /solver as from a recorded hand.
            Assert.Equal(new[] { "2", "3" }, nlhe.Players.Where(p => p.Enabled).Select(p => p.Id));
            Assert.Null(Seats(r, "nlhe", 2).StartsOn);
            Assert.Equal(new[] { "flop" }, Seats(r, "nlhe", 3).StartsOn);
            // A heads-up tree starts on any of the three: the board is
            // published with that street as its root.
            Assert.Equal(new[] { "flop", "turn", "river" },
                nlhe.StartingStreets.Where(s => s.Enabled).Select(s => s.Id));
            Assert.All(nlhe.StartingStreets, s => Assert.Empty(s.RestrictedBy));
        }

        [Fact]
        public void AHoldemTurnOrRiver_IsOffWhileALayerIsBehind_AndThatLayerIsNamed()
        {
            // A worker from before them: it lists the flop alone, and says why
            // in its own words. The API takes the tree, so it is not named.
            var old = Build(Row(FlopOnlyWorker()));
            foreach (var street in new[] { "turn", "river" })
            {
                var option = Street(old, "nlhe", street);
                Assert.False(option.Enabled);
                Assert.Equal(new[] { "worker" }, option.RestrictedBy);
                Assert.Equal(FlopOnlyReason, option.Reason);
            }
            Assert.True(Street(old, "nlhe", "flop").Enabled);
            // That worker names no target for them either, and nothing is made up.
            Assert.Empty(old.Solve!.PerGame["nlhe"].PerStreet);
            // Omaha's streets are its own entry's, and do not move.
            Assert.True(Street(old, "plo", "turn").Enabled);

            // Solves from /solver routed back to PioSOLVER: its watcher
            // publishes a flop with its turns, so the API closes the two later
            // streets itself, and the flop stays as it was.
            var pio = SolverCapabilities.Build(
                Array.Empty<SolverCapabilities.WorkerRow>(), Now, 300, SolveJobSolver.Pio);
            Assert.True(Street(pio, "nlhe", "flop").Enabled);
            foreach (var street in new[] { "turn", "river" })
            {
                Assert.Equal(new[] { "api" }, Street(pio, "nlhe", street).RestrictedBy);
                Assert.Equal(LaterStreetSolves.SolverReason, Street(pio, "nlhe", street).Reason);
            }
        }

        [Fact]
        public void EveryRestrictedValue_NamesTheLayersThatRestrictIt()
        {
            var r = Build(Row(Report()));

            // The engine solves three seats, the worker carries them and the
            // upload takes them, so nothing stands in the way of three...
            var three = Seats(r, "nlhe", 3);
            Assert.True(three.Enabled);
            Assert.Empty(three.RestrictedBy);

            // ...while four the worker does not carry yet, and says so itself.
            // The upload would take four, so it is the worker alone.
            var four = Seats(r, "nlhe", 4);
            Assert.Equal(new[] { "worker" }, four.RestrictedBy);
            Assert.Equal(
                Report()["pipeline"]!["per_game"]!["nlhe"]!["players"]!["reason"]!.GetValue<string>(), four.Reason);
            Assert.Equal(Enumerable.Range(2, 8).Select(n => n.ToString()), Game(r, "nlhe").Players.Select(p => p.Id));

            // Three players for an account the multiway switch is closed to:
            // the API, in the switch's own words, as a recorded hand is told.
            var closed = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver,
                multiwayRefusal: MultiwaySolves.OffReason);
            Assert.Equal(new[] { "api" }, Seats(closed, "nlhe", 3).RestrictedBy);
            Assert.Equal(MultiwaySolves.OffReason, Seats(closed, "nlhe", 3).Reason);
            Assert.Equal(MultiwaySolves.OffReason, Seats(closed, "plo", 3).Reason);
            Assert.True(Seats(closed, "nlhe", 2).Enabled && Seats(closed, "plo", 2).Enabled);

            // The engine starts a tree on any street, and so does this queue
            // now; a worker that still publishes a flop only is the one named.
            Assert.Equal(new[] { "flop", "turn", "river" }, Game(r, "nlhe").StartingStreets.Select(s => s.Id));
            Assert.Empty(Street(r, "nlhe", "turn").RestrictedBy);
            var turn = Street(Build(Row(FlopOnlyWorker())), "nlhe", "turn");
            Assert.Equal(new[] { "worker" }, turn.RestrictedBy);
            Assert.Contains("start on the flop", turn.Reason);
        }

        [Fact]
        public void Today_PloIsAHeadsUpFlopTurnOrRiver_AndTheToyGamesAreNotListed()
        {
            var r = Build(Row(Report()));

            // Every layer carries it: the engine solves it, the worker
            // publishes it and the upload takes it.
            var plo = Game(r, "plo");
            Assert.Equal("Pot-Limit Omaha", plo.Label);
            Assert.True(plo.Enabled);
            Assert.Empty(plo.RestrictedBy);

            // Heads-up or three players. The sampled core deals a flop to six
            // seats, so those counts are listed; the worker carries three of
            // them, and names itself for the rest.
            Assert.Equal(new[] { "2", "3", "4", "5", "6" }, plo.Players.Select(p => p.Id));
            Assert.Equal(new[] { "2", "3" }, plo.Players.Where(p => p.Enabled).Select(p => p.Id));
            Assert.True(Seats(r, "plo", 2).Enabled);
            Assert.Equal(new[] { "worker" }, Seats(r, "plo", 4).RestrictedBy);
            // A third seat is a flop's: a heads-up tree may start on any of
            // the game's streets, a tree of three on the flop alone.
            Assert.Null(Seats(r, "plo", 2).StartsOn);
            Assert.Equal(new[] { "flop" }, Seats(r, "plo", 3).StartsOn);

            // A flop (on the sampled core), a turn or a river. Every layer
            // carries all three, so none is restricted, as none of hold'em's
            // is.
            Assert.Equal(new[] { "flop", "turn", "river" }, plo.StartingStreets.Select(s => s.Id));
            Assert.True(Street(r, "plo", "river").Enabled);
            Assert.True(Street(r, "plo", "turn").Enabled);
            Assert.True(Street(r, "plo", "flop").Enabled);
            Assert.Empty(Street(r, "plo", "turn").RestrictedBy);
            Assert.Empty(Street(r, "plo", "flop").RestrictedBy);
            Assert.True(Street(r, "nlhe", "river").Enabled);
            Assert.True(Street(r, "nlhe", "turn").Enabled);
            Assert.True(Street(r, "nlhe", "flop").Enabled);

            // The engine also reports kuhn, leduc and the jam/fold preflop
            // game. None is a postflop tree, so none is an option here.
            Assert.Equal(new[] { "nlhe", "plo" }, r.Games.Select(g => g.Id));
        }

        [Fact]
        public void PloClosedToThisCaller_IsTheApisLayer_AndNothingElseChanges()
        {
            var open = Build(Row(Report()));
            var closed = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver, PloSolves.OffReason);

            var plo = Game(closed, "plo");
            Assert.False(plo.Enabled);
            Assert.Equal(new[] { "api" }, plo.RestrictedBy);
            Assert.Equal(PloSolves.OffReason, plo.Reason);
            // The game is closed; what it would be once open is still drawn.
            Assert.True(Seats(closed, "plo", 2).Enabled);
            Assert.True(Street(closed, "plo", "river").Enabled);

            var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
            Assert.Equal(
                JsonSerializer.Serialize(Game(open, "nlhe"), options),
                JsonSerializer.Serialize(Game(closed, "nlhe"), options));
        }

        [Fact]
        public void AnEngineBuildFromBeforePlo_IsNamedAsTheLayerThatRulesItOut()
        {
            var report = Report();
            report["engine"]!["games"]!.AsObject().Remove("plo");
            var r = Build(Row(report));

            var plo = Game(r, "plo");
            Assert.False(plo.Enabled);
            Assert.Equal(new[] { "engine" }, plo.RestrictedBy);
            Assert.Contains("has no Pot-Limit Omaha game", plo.Reason);
            // The worker and the upload still name what they would carry.
            Assert.Equal(new[] { "engine" }, Seats(r, "plo", 2).RestrictedBy);
            Assert.Equal(new[] { "engine" }, Street(r, "plo", "river").RestrictedBy);
        }

        [Fact]
        public void AWorkerFromBeforePlo_IsNamedAsTheLayerThatRulesItOut()
        {
            // The report an htsolver worker sent before it carried the game:
            // hold'em only, from the flop only, and no per-game limits at all.
            var report = FlopOnlyWorker();
            var pipeline = report["pipeline"]!.AsObject();
            pipeline["games"] = new JsonObject
            {
                ["allowed"] = new JsonArray("nlhe"),
                ["reason"] = "This queue's worker builds and publishes No-Limit Hold'em trees only.",
            };
            pipeline.Remove("per_game");
            var r = Build(Row(report));

            var plo = Game(r, "plo");
            Assert.False(plo.Enabled);
            Assert.Equal(new[] { "worker" }, plo.RestrictedBy);
            Assert.Contains("No-Limit Hold'em trees only", plo.Reason);     // the worker's own words
            // Its one table of limits stands for every game, so it starts no
            // tree on the river.
            Assert.Equal(new[] { "worker" }, Street(r, "plo", "river").RestrictedBy);
            // Hold'em is untouched by any of it.
            Assert.True(Game(r, "nlhe").Enabled);
            Assert.True(Street(r, "nlhe", "flop").Enabled);

            // One such worker beside an updated one still rules it out: either
            // may claim the job.
            var mixed = Build(Row(report, "old-box"), Row(Report(), "new-box"));
            Assert.Equal(new[] { "worker" }, Game(mixed, "plo").RestrictedBy);
        }

        // --------------------------------------- what a recorded hand is offered

        private static SolverCapabilities.Option HandSeats(SolverCapabilities.Response r, string game, int n) =>
            r.HandHistory.Games.Single(g => g.Id == game).Players.Single(p => p.Id == n.ToString());

        [Fact]
        public void ARecordedPloHand_IsOfferedAFlopSolve_HeadsUp()
        {
            var r = Build(Row(Report()));

            // The games whose hands are solved as documents: Omaha, and
            // hold'em past two players (ARecordedHoldemHand... below).
            Assert.Equal(new[] { "nlhe", "plo" }, r.HandHistory.Games.Select(g => g.Id));
            var plo = r.HandHistory.Games.Single(g => g.Id == "plo");
            Assert.Equal("Pot-Limit Omaha", plo.Label);
            Assert.True(plo.Enabled);
            Assert.Empty(plo.RestrictedBy);
            // One verdict per number of players at the flop, the game's and
            // the flop's already folded into it.
            Assert.Equal(new[] { "2", "3", "4", "5", "6" }, plo.Players.Select(p => p.Id));
            Assert.True(HandSeats(r, "plo", 2).Enabled);
        }

        [Fact]
        public void ARecordedPloHand_IsOfferedAFlopSolve_ThreeHanded_AndNoFurtherYet()
        {
            var r = Build(Row(Report()));

            var three = HandSeats(r, "plo", 3);
            Assert.True(three.Enabled);
            Assert.Equal("3 players", three.Label);
            // Four the worker does not carry yet; the engine and the upload do.
            var four = HandSeats(r, "plo", 4);
            Assert.False(four.Enabled);
            Assert.Equal(new[] { "worker" }, four.RestrictedBy);

            // The multiway switch closes the third seat and leaves heads-up alone.
            var closed = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver,
                multiwayRefusal: MultiwaySolves.OffReason);
            Assert.Equal(new[] { "api" }, HandSeats(closed, "plo", 3).RestrictedBy);
            Assert.Equal(MultiwaySolves.OffReason, HandSeats(closed, "plo", 3).Reason);
            Assert.True(HandSeats(closed, "plo", 2).Enabled);
            Assert.True(closed.HandHistory.Games.Single(g => g.Id == "plo").Enabled);

            // An engine from before three-seat Omaha: its sampled core is heads-up.
            var oldEngine = Report();
            oldEngine["engine"]!["games"]!["plo"]!["cores"]!["sampled"]!["seats"] = new JsonArray(2);
            var unsolved = HandSeats(Build(Row(oldEngine)), "plo", 3);
            Assert.Contains("engine", unsolved.RestrictedBy);
            Assert.Contains("does not solve 3-player", unsolved.Reason);

            // A worker from before it: its Omaha is heads-up.
            var oldWorker = Report();
            oldWorker["pipeline"]!["per_game"]!["plo"]!["players"]!["allowed"] = new JsonArray(2);
            var behind = HandSeats(Build(Row(oldWorker)), "plo", 3);
            Assert.Equal(new[] { "worker" }, behind.RestrictedBy);
        }

        [Fact]
        public void AHandsOffer_IsOff_WhenTheFlopIs_AndNamesWhoRulesItOut()
        {
            // A worker from before the PLO flop: a turn or a river only. /solver
            // still offers those; a recorded hand's solve starts on the flop.
            var report = Report();
            report["pipeline"]!["per_game"]!["plo"]!["starting_streets"]!["allowed"] = new JsonArray("turn", "river");
            var r = Build(Row(report));

            Assert.True(Game(r, "plo").Enabled);
            Assert.True(Street(r, "plo", "river").Enabled);
            var flop = Street(r, "plo", "flop");
            Assert.False(flop.Enabled);

            var hand = r.HandHistory.Games.Single(g => g.Id == "plo");
            Assert.False(hand.Enabled);
            var two = HandSeats(r, "plo", 2);
            Assert.False(two.Enabled);
            Assert.Equal(flop.RestrictedBy, two.RestrictedBy);
            Assert.Equal(flop.Reason, two.Reason);
            Assert.Equal(flop.Reason, hand.Reason);
        }

        [Fact]
        public void ARecordedHoldemHand_IsOfferedAMultiwaySolve_FromThreePlayers()
        {
            var r = Build(Row(Report()));

            // Heads-up is not asked here: that hand is a board in the library.
            var nlhe = r.HandHistory.Games.Single(g => g.Id == "nlhe");
            Assert.Equal(Enumerable.Range(3, 7).Select(n => n.ToString()), nlhe.Players.Select(p => p.Id));
            Assert.True(nlhe.Enabled);
            Assert.True(HandSeats(r, "nlhe", 3).Enabled);
            Assert.Equal("3 players", HandSeats(r, "nlhe", 3).Label);

            // Four the worker does not carry yet; the engine and the upload do.
            var four = HandSeats(r, "nlhe", 4);
            Assert.False(four.Enabled);
            Assert.Equal(new[] { "worker" }, four.RestrictedBy);

            // /solver's own answer is the same one from two seats up: a
            // third seat there is as open as it is for a hand.
            Assert.Equal(new[] { "2", "3" }, Game(r, "nlhe").Players.Where(p => p.Enabled).Select(p => p.Id));
        }

        [Fact]
        public void AMultiwayHand_IsOff_ForACallerTheSwitchKeepsOut_AndWhenALayerIsBehind()
        {
            // The API's own refusal (MultiwaySolves.Refusal), and only past
            // two seats: a heads-up Omaha hand's verdict is untouched.
            var closed = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver,
                multiwayRefusal: MultiwaySolves.OffReason);
            var three = HandSeats(closed, "nlhe", 3);
            Assert.False(three.Enabled);
            Assert.Equal(new[] { "api" }, three.RestrictedBy);
            Assert.Equal(MultiwaySolves.OffReason, three.Reason);
            Assert.False(closed.HandHistory.Games.Single(g => g.Id == "nlhe").Enabled);
            Assert.True(HandSeats(closed, "plo", 2).Enabled);

            // A worker from before multiway hold'em: its hold'em is heads-up.
            var oldWorker = Report();
            oldWorker["pipeline"]!["per_game"]!.AsObject().Remove("nlhe");
            var behind = HandSeats(Build(Row(oldWorker)), "nlhe", 3);
            Assert.False(behind.Enabled);
            Assert.Contains("worker", behind.RestrictedBy);

            // An engine that solves three seats and cannot read one back a
            // decision at a time (no `spot.seats`): the engine is what is named.
            var oldEngine = Report();
            oldEngine["engine"]!.AsObject().Remove("spot");
            var unread = HandSeats(Build(Row(oldEngine)), "nlhe", 3);
            Assert.Equal(new[] { "engine" }, unread.RestrictedBy);
            Assert.Contains("cannot read one back", unread.Reason);

            // htsolver rolled back: PioSOLVER builds no tree of three players.
            var rolledBack = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.Pio);
            var none = HandSeats(rolledBack, "nlhe", 3);
            Assert.False(none.Enabled);
            Assert.Equal(MultiwaySolves.SolverReason, none.Reason);
        }

        [Fact]
        public void AHandsOffer_HasItsOwnRefusal_ApartFromTheSolverPages()
        {
            // Recorded hands switched off, /solver's trees left alone...
            var handsOff = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver,
                ploRefusal: null, ploHandRefusal: PloSolves.HandsOffReason);
            Assert.True(Game(handsOff, "plo").Enabled);
            var two = HandSeats(handsOff, "plo", 2);
            Assert.False(two.Enabled);
            Assert.Equal(new[] { "api" }, two.RestrictedBy);
            Assert.Equal(PloSolves.HandsOffReason, two.Reason);

            // ...and the other way round the hand's answer is its own too.
            var solverOff = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver,
                ploRefusal: PloSolves.OffReason, ploHandRefusal: null);
            Assert.False(Game(solverOff, "plo").Enabled);
            Assert.True(HandSeats(solverOff, "plo", 2).Enabled);
        }

        [Fact]
        public void WithNoWorker_OrHtsolverRolledBack_AHandIsOfferedNothing()
        {
            var none = Build();
            Assert.False(none.Available);
            Assert.All(none.HandHistory.Games, g => Assert.False(g.Enabled));

            var rolledBack = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.Pio);
            var plo = rolledBack.HandHistory.Games.Single(g => g.Id == "plo");
            Assert.False(plo.Enabled);
            Assert.Equal(PloSolves.HandSolverReason, plo.Reason);
        }

        // ------------------------------------ a flop's turns, published at solve

        /// <summary>
        /// A worker publishes a flop's most played turn streets by itself
        /// once it has solved the flop, within a budget of streets and of
        /// seconds (watcher/ht_solve_watcher.py, turns_at_solve). The page
        /// prints the figures, so they pass through as the worker stated
        /// them - and are left out wherever no turn is published ahead, so a
        /// page never promises one.
        /// </summary>
        [Fact]
        public void TheTurnsAFlopPublishesAtSolve_ArePassedOnAsTheWorkerStatedThem()
        {
            var stated = Report()["pipeline"]!["solve"]!["turns_at_solve"]!;
            var turns = Build(Row(Report())).Solve!.TurnsAtSolve!;
            Assert.Equal(stated["max_streets"]!.GetValue<int>(), turns.MaxStreets);
            Assert.Equal(stated["max_seconds"]!.GetValue<double>(), turns.MaxSeconds);
            Assert.True(turns.MaxStreets > 0 && turns.MaxSeconds > 0);
            Assert.True(turns.WholeRanges);

            static JsonObject With(Action<JsonObject> edit)
            {
                var report = Report();
                edit((JsonObject)report["pipeline"]!["solve"]!);
                return report;
            }

            // Whole ranges switched off on the worker.
            var bare = Build(Row(With(s => s["turns_at_solve"]!["whole_ranges"] = false))).Solve!.TurnsAtSolve!;
            Assert.False(bare.WholeRanges);
            Assert.Equal(turns.MaxStreets, bare.MaxStreets);

            // A worker from before the key, one set to publish none, and a
            // key that does not read: nothing is said, which the page reads
            // as "every later street when its card is dealt".
            Assert.Null(Build(Row(With(s => s.Remove("turns_at_solve")))).Solve!.TurnsAtSolve);
            Assert.Null(Build(Row(With(s => s["turns_at_solve"]!["max_streets"] = 0))).Solve!.TurnsAtSolve);
            Assert.Null(Build(Row(With(s => s["turns_at_solve"]!["max_seconds"] = 0))).Solve!.TurnsAtSolve);
            Assert.Null(Build(Row(With(s => s["turns_at_solve"] = "600"))).Solve!.TurnsAtSolve);
            Assert.Null(Build(Row(With(s => s["turns_at_solve"]!["max_streets"] = "many"))).Solve!.TurnsAtSolve);
        }

        [Fact]
        public void WhileWorkersAreToldToPublishADocumentABlob_NoTurnIsSaidToBePublishedAhead()
        {
            // Solve:Spots:StreetFiles = false sends new solves back to the
            // older layout, where a worker publishes no turn ahead whatever
            // its own budget says.
            var off = SolverCapabilities.Build(
                new[] { Row(Report()) }, Now, 300, SolveJobSolver.HtSolver, streetFiles: false);
            Assert.True(off.Available);
            Assert.Null(off.Solve!.TurnsAtSolve);
            // Nothing else about the answer moves with it.
            Assert.Equal(Build(Row(Report())).Solve!.PerGame.Keys, off.Solve.PerGame.Keys);

            // And the key is absent from the JSON, not null: a page from
            // before it reads the same response it always did.
            var json = JsonSerializer.Serialize(off, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            Assert.DoesNotContain("turnsAtSolve", json);
            Assert.Contains("turnsAtSolve", JsonSerializer.Serialize(
                Build(Row(Report())), new JsonSerializerOptions(JsonSerializerDefaults.Web)));
        }

        // ----------------------------------------- the response, as the page gets it

        /// <summary>
        /// The response for today's report, byte for byte, is
        /// frontend/e2e/fixtures/solver-capabilities.json - the file the
        /// frontend's /solver specs are driven by. So the chain is pinned end
        /// to end with real output at every link: `engine capabilities` ->
        /// the worker's report -> this response -> the page. To regenerate
        /// after a deliberate change: UPDATE_FIXTURES=1 dotnet test.
        /// </summary>
        [Fact]
        public void TheResponse_IsTheFixtureTheFrontendIsTestedAgainst()
        {
            var json = JsonSerializer.Serialize(
                Build(Row(Report())),
                new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true })
                .Replace("\r\n", "\n") + "\n";

            if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
            {
                File.WriteAllText(SourcePath("frontend", "e2e", "fixtures", "solver-capabilities.json"), json);
                return;
            }
            var expected = File.ReadAllText("Fixtures/frontend/solver-capabilities.json")
                .Replace("\r\n", "\n");
            Assert.Equal(expected, json);
        }

        /// <summary>A path in the source tree, from this file's own location.</summary>
        private static string SourcePath(
            string a, string b, string c, string d,
            [System.Runtime.CompilerServices.CallerFilePath] string thisFile = "")
        {
            var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(thisFile)!, "..", ".."));
            return Path.Combine(root, a, b, c, d);
        }

        // ------------------------------------- what still blocks it, tomorrow

        [Fact]
        public void APloFlop_IsTheSampledCoresAlone_AndOnlyWhereTheWorkerRunsIt()
        {
            // Today's report: the engine starts a PLO flop on the sampled core
            // only, and the worker runs that core for PLO. Every layer carries it.
            var today = Build(Row(Report()));
            Assert.Equal(new[] { "flop", "turn", "river" }, Game(today, "plo").StartingStreets.Select(s => s.Id));
            Assert.All(Game(today, "plo").StartingStreets, s => Assert.True(s.Enabled, s.Id));
            // The sampled core deals an Omaha flop to more seats, and the
            // worker carries three: a third seat is on, and the flop is where
            // such a tree starts.
            Assert.True(Seats(today, "plo", 3).Enabled);
            Assert.Equal(new[] { "flop" }, Seats(today, "plo", 3).StartsOn);

            // A worker that does not run the sampled core for PLO (one from
            // before the per-game cores) leaves the flop off, and says the
            // engine starts it only on a core this queue does not run.
            var noSampled = Report();
            noSampled["pipeline"]!["per_game"]!["plo"]!.AsObject().Remove("cores");
            var flop = Street(Build(Row(noSampled)), "plo", "flop");
            Assert.Equal(new[] { "engine" }, flop.RestrictedBy);
            Assert.Contains("only on a core this queue does not run", flop.Reason);
            Assert.True(Street(Build(Row(noSampled)), "plo", "turn").Enabled);

            // A worker from before the flop: its own PLO streets stop at the turn too.
            var older = noSampled.DeepClone().AsObject();
            older["pipeline"]!["per_game"]!["plo"]!["starting_streets"]!["allowed"] = new JsonArray("turn", "river");
            Assert.Equal(new[] { "engine", "worker" }, Street(Build(Row(older)), "plo", "flop").RestrictedBy);

            // An engine from before a core named its own streets: the game's
            // list is every core's, and it has no flop.
            var oldEngine = Report();
            oldEngine["engine"]!["games"]!["plo"]!["cores"]!["sampled"]!.AsObject().Remove("starting_streets");
            var unknown = Street(Build(Row(oldEngine)), "plo", "flop");
            Assert.Equal(new[] { "engine" }, unknown.RestrictedBy);
            Assert.Contains("cannot start a Pot-Limit Omaha tree on the flop", unknown.Reason);

            // Hold'em is unmoved: its pipeline cores are the top-level list,
            // and all three of its streets are the exact core's.
            Assert.Equal(new[] { "flop", "turn", "river" },
                Game(today, "nlhe").StartingStreets.Where(s => s.Enabled).Select(s => s.Id));
            Assert.Equal(new[] { "flop", "turn", "river" },
                Game(Build(Row(noSampled)), "nlhe").StartingStreets.Where(s => s.Enabled).Select(s => s.Id));
        }

        [Fact]
        public void APloFlops_SolveSettings_AreItsDealsAndTimeBudget_NotATarget()
        {
            var r = Build(Row(Report()));
            var flop = r.Solve!.PerGame["plo"].PerStreet["flop"];
            Assert.Null(flop.TargetExploitablePct);
            Assert.Equal(1_000_000_000, flop.Deals);
            Assert.Equal(2700, flop.MaxSeconds);
            Assert.Equal("sampled", flop.Core);
            Assert.Equal("monker_plo", flop.Abstraction);
            Assert.Equal(0.1, r.Solve.PerGame["plo"].PerStreet["turn"].TargetExploitablePct);
            Assert.Null(r.Solve.PerGame["plo"].PerStreet["turn"].Deals);

            // A street entry with neither is junk and is left out.
            var junk = Report();
            junk["pipeline"]!["solve"]!["per_game"]!["plo"]!["per_street"]!["flop"] =
                JsonNode.Parse("""{"core":"sampled","deals":-4}""");
            Assert.False(Build(Row(junk)).Solve!.PerGame["plo"].PerStreet.ContainsKey("flop"));
        }

        [Fact]
        public void AWorkerThatNamesNoTargetOfAGamesOwn_ReportsTheOneForEverything()
        {
            // A worker from before the key, and one whose entry is junk.
            var older = Report();
            older["pipeline"]!["solve"]!.AsObject().Remove("per_game");
            var r = Build(Row(older));
            Assert.Equal(0.2, r.Solve!.TargetExploitablePct);
            Assert.Empty(r.Solve.PerGame);

            var junk = Report();
            junk["pipeline"]!["solve"]!["per_game"] = JsonNode.Parse(
                """{"plo":{"target_exploitable_pct":-1,"per_street":{"turn":{"target_exploitable_pct":"x"},"Not A Street":{"target_exploitable_pct":1}}},"nlhe":7}""");
            Assert.Empty(Build(Row(junk)).Solve!.PerGame);
        }

        [Fact]
        public void ALayerFromBeforeThePloTurn_IsNamedAsWhatBlocksIt()
        {
            // A worker that has not been updated still says river only.
            var oldWorker = Report();
            oldWorker["pipeline"]!["per_game"]!["plo"]!["starting_streets"] = JsonNode.Parse(
                """{"allowed":["river"],"reason":"The worker publishes a river only."}""");
            var turn = Street(Build(Row(oldWorker)), "plo", "turn");
            Assert.False(turn.Enabled);
            Assert.Equal(new[] { "worker" }, turn.RestrictedBy);
            Assert.Equal("The worker publishes a river only.", turn.Reason);

            // So does an engine build from before the turn; the street is
            // still drawn, because the worker and the upload both name it.
            // (The flop is the sampled core's own list, and unmoved.)
            var oldEngine = Report();
            oldEngine["engine"]!["games"]!["plo"]!["starting_streets"] = new JsonArray("river");
            var behind = Build(Row(oldEngine));
            Assert.Equal(new[] { "flop", "turn", "river" }, Game(behind, "plo").StartingStreets.Select(s => s.Id));
            Assert.Equal(new[] { "engine" }, Street(behind, "plo", "turn").RestrictedBy);
            Assert.True(Street(behind, "plo", "river").Enabled);
            Assert.True(Street(behind, "plo", "flop").Enabled);
        }

        [Fact]
        public void AThirdSeat_IsOffOnlyWhereALayerDoesNotCarryIt()
        {
            // Today every layer carries three seats, and nothing blocks them.
            Assert.True(Seats(Build(Row(Report())), "nlhe", 3).Enabled);

            // A worker that carries hold'em heads-up only is the one layer
            // named; the upload itself takes the seat.
            var report = Report();
            report["pipeline"]!["per_game"]!["nlhe"]!["players"]!["allowed"] = new JsonArray(2);
            var r = Build(Row(report));
            Assert.Equal(new[] { "worker" }, Seats(r, "nlhe", 3).RestrictedBy);
            Assert.True(Seats(r, "nlhe", 2).Enabled);
        }

        [Fact]
        public void AnUnknownFutureValue_IsADisabledLabelledOption_NotAnError()
        {
            var report = Report();
            report["engine"]!["games"]!["shortdeck"] = JsonNode.Parse(
                """{"cores":{"vectorized":{"seats":[2]}},"starting_streets":["flop","bomb_pot"],"tree_options":{"new":["x"]}}""");
            // Junk a future (or broken) worker might send is skipped, not fatal.
            report["engine"]!["games"]!["Not An Id!"] = JsonNode.Parse("""{"starting_streets":["flop"]}""");
            report["engine"]!["games"]!["nlhe"]!["cores"]!["quantum"] = JsonNode.Parse("""{"seats":[2,"many",40]}""");
            report["engine"]!["games"]!["nlhe"]!["future_dimension"] = "anything";

            var r = Build(Row(report));
            Assert.True(r.Available);
            Assert.Equal(new[] { "nlhe", "plo", "shortdeck" }, r.Games.Select(g => g.Id));
            var shortdeck = Game(r, "shortdeck");
            Assert.Equal("shortdeck", shortdeck.Label);
            Assert.False(shortdeck.Enabled);
            Assert.Equal(new[] { "worker", "api" }, shortdeck.RestrictedBy);
            Assert.Equal(EngineTreeValidator.Limits.GameReason, shortdeck.Reasons[1].Reason);
            Assert.Equal(new[] { "flop", "bomb_pot" }, shortdeck.StartingStreets.Select(s => s.Id));
            // A street nobody has heard of is drawn, disabled, under its id.
            var bombPot = shortdeck.StartingStreets.Single(s => s.Id == "bomb_pot");
            Assert.Equal("Bomb_pot", bombPot.Label);
            Assert.Equal(new[] { "worker", "api" }, bombPot.RestrictedBy);
            // The unknown core's absurd seat count is out of range and dropped.
            Assert.DoesNotContain(Game(r, "nlhe").Players, p => p.Id == "40");
            Assert.True(Seats(r, "nlhe", 2).Enabled);
        }

        [Fact]
        public void WithTwoWorkers_AValueIsSupportedOnlyWhenBothSupportIt()
        {
            var wide = Report();
            wide["pipeline"]!["per_game"]!["nlhe"]!["players"]!["allowed"] = new JsonArray(2, 3, 4);
            var r = Build(Row(wide, "worker-a"), Row(Report(), "worker-b"));

            Assert.Equal(2, r.Workers);
            Assert.True(Seats(r, "nlhe", 2).Enabled);
            Assert.True(HandSeats(r, "nlhe", 3).Enabled);
            // Either worker may claim the job, and one of them cannot carry it.
            Assert.Equal(new[] { "worker" }, Seats(r, "nlhe", 4).RestrictedBy);
            Assert.Equal(new[] { "worker" }, HandSeats(r, "nlhe", 4).RestrictedBy);
        }

        // ------------------------------------------------------- unavailable

        [Fact]
        public void NoReport_MeansUnavailable()
        {
            var r = Build();
            Assert.False(r.Available);
            Assert.Equal("No solver worker has reported in yet.", r.UnavailableReason);
            Assert.Equal(0, r.Workers);

            // The option is still drawn - disabled, with the reason.
            var nlhe = Game(r, "nlhe");
            Assert.False(nlhe.Enabled);
            Assert.Equal(new[] { "worker" }, nlhe.RestrictedBy);
            Assert.Equal(r.UnavailableReason, nlhe.Reason);
            Assert.False(Seats(r, "nlhe", 2).Enabled);
        }

        [Fact]
        public void AStaleReport_MeansUnavailable_AndSaysHowLongAgo()
        {
            var r = Build(Row(Report(), ageSeconds: 301));
            Assert.False(r.Available);
            Assert.Equal("The solver worker was last heard from 5 minutes ago.", r.UnavailableReason);
            Assert.Equal(Now.AddSeconds(-301), r.LastSeenUtc);

            Assert.True(Build(Row(Report(), ageSeconds: 300)).Available);
        }

        [Fact]
        public void AnOldWorkerUnderANewApi_IsUnavailable()
        {
            // An engine build from before `capabilities`: the worker reports no
            // document rather than guessing.
            var noEngine = Report();
            noEngine["engine"] = null;
            var r = Build(Row(noEngine));
            Assert.False(r.Available);
            Assert.Contains("does not report what it can solve", r.UnavailableReason);
        }

        [Theory]
        [InlineData("engine")]
        [InlineData("pipeline")]
        public void ASchemaThisApiDoesNotKnow_IsUnavailable_NotMisread(string part)
        {
            var report = Report();
            report[part]!["schema"] = 2;
            var r = Build(Row(report));
            Assert.False(r.Available);
            Assert.Contains("format this site does not read yet", r.UnavailableReason);
        }

        [Fact]
        public void AnUnreadableRow_IsUnavailable_AndAnotherWorkersGoodReportStillCounts()
        {
            var garbage = new SolverCapabilities.WorkerRow("w0", "htsolver", "not json", Now);
            Assert.False(Build(garbage).Available);

            var r = Build(garbage, Row(Report()));
            Assert.True(r.Available);
            Assert.Equal(1, r.Workers);
        }

        [Fact]
        public void AReportFromAnotherSolver_IsNotAnHtsolverWorker()
        {
            Assert.False(Build(Row(Report(), solver: "pio")).Available);
        }

        [Fact]
        public void RoutedBackToPio_OnlyTheUploadsOwnLimitsApply()
        {
            var r = SolverCapabilities.Build(
                Array.Empty<SolverCapabilities.WorkerRow>(), Now, 300, SolveJobSolver.Pio);
            Assert.True(r.Available);
            Assert.Equal("pio", r.Solver);
            Assert.True(Game(r, "nlhe").Enabled);
            Assert.True(Seats(r, "nlhe", 2).Enabled);
            Assert.True(Street(r, "nlhe", "flop").Enabled);
            // PioSOLVER has no Omaha, whoever asks.
            Assert.Equal(new[] { "api" }, Game(r, "plo").RestrictedBy);
            Assert.Equal(PloSolves.SolverReason, Game(r, "plo").Reason);
        }

        // ------------------------------------------- the API's own layer

        [Fact]
        public void TheApisLimits_AreTheOnesItsValidatorEnforces()
        {
            JsonObject? Validate(JsonObject t, string? board) => EngineTreeValidator.Validate(
                JsonDocument.Parse(t.ToJsonString()).RootElement, board, 100, out _);

            var limits = EngineTreeValidator.Limits.Nlhe;
            var tree = EngineTreeValidatorTests.ValidTree();
            Assert.Equal(limits.Game, tree["game"]!.GetValue<string>());
            Assert.Equal(limits.Players, tree["players"]!.AsArray().Count);
            Assert.Equal(new[] { ("flop", 3), ("turn", 4), ("river", 5) },
                limits.Starts.Select(s => (s.Street, s.BoardCards)));
            Assert.NotNull(limits.StartFor(tree["board"]!.GetValue<string>().Split(' ').Length));

            var board = string.Concat(tree["board"]!.GetValue<string>().Split(' '));
            Assert.NotNull(Validate(tree, board));

            var unknown = EngineTreeValidatorTests.ValidTree();
            unknown["game"] = "plo5";
            Assert.Null(Validate(unknown, board));
            Assert.Null(EngineTreeValidator.Limits.For("plo5"));

            // Three to MaxPlayers seats are a tree from /solver or from a
            // recorded hand, with no Pio text to agree with; one more is
            // nobody's.
            Assert.Equal(9, limits.MaxPlayers);
            Assert.True(limits.TakesPlayers(3) && !limits.TakesPlayers(10));
            var three = EngineTreeValidatorTests.ValidTree();
            three["players"]!.AsArray().Add(three["players"]![0]!.DeepClone());
            Assert.NotNull(Validate(three, null));
            var ten = EngineTreeValidatorTests.ValidTree();
            while (ten["players"]!.AsArray().Count < 10)
                ten["players"]!.AsArray().Add(ten["players"]![0]!.DeepClone());
            Assert.Null(Validate(ten, board));

            // A street is listed with its board size, and the tree sizes the
            // streets it bets on: a flop's sizing on four cards is refused, a
            // turn's is the tree the limits describe.
            var turn = EngineTreeValidatorTests.ValidTree();
            turn["board"] = tree["board"]!.GetValue<string>() + " 2c";
            Assert.Null(Validate(turn, board + "2c"));
            Assert.NotNull(Validate(EngineTreeValidatorTests.ValidLaterStreetTree(), "QhJhTh2c"));
            Assert.NotNull(Validate(EngineTreeValidatorTests.ValidLaterStreetTree("Qh Jh Th 2c 5d"), "QhJhTh2c5d"));
            Assert.True(limits.StartsOn("flop") && limits.StartsOn("turn") && limits.StartsOn("river"));

            // The same three limits for the other game it accepts.
            var ploLimits = EngineTreeValidator.Limits.Plo;
            var plo = EngineTreeValidatorTests.ValidPloTree();
            Assert.Equal(ploLimits.Game, plo["game"]!.GetValue<string>());
            Assert.Equal(ploLimits.Players, plo["players"]!.AsArray().Count);
            Assert.Equal(new[] { ("flop", 3), ("turn", 4), ("river", 5) },
                ploLimits.Starts.Select(s => (s.Street, s.BoardCards)));
            Assert.Equal("river", ploLimits.StartFor(plo["board"]!.GetValue<string>().Split(' ').Length)!.Street);
            Assert.True(ploLimits.StartsOn("flop") && ploLimits.StartsOn("turn") && ploLimits.StartsOn("river"));
            Assert.NotNull(Validate(plo, null));
            Assert.NotNull(Validate(EngineTreeValidatorTests.ValidPloTurnTree(), null));
            Assert.NotNull(Validate(EngineTreeValidatorTests.ValidPloFlopTree(), null));

            var ploThree = EngineTreeValidatorTests.ValidPloTree();
            ploThree["players"]!.AsArray().Add(ploThree["players"]![0]!.DeepClone());
            Assert.Null(Validate(ploThree, null));
            Assert.Null(Validate(EngineTreeValidatorTests.ValidPloTree("Ah Kd"), null));

            Assert.Equal(new[] { "nlhe", "plo" }, EngineTreeValidator.Limits.Games.Select(g => g.Game));
        }

        // ------------------------------------------------------- controller

        private static AppDbContext NewDb() =>
            new(new DbContextOptionsBuilder<AppDbContext>()
                .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString()).Options);

        private const string AdminEmail = "admin@example.com";

        private static SolverController Controller(
            AppDbContext db, Dictionary<string, string?>? config = null, bool admin = false)
        {
            var claims = new List<Claim> { new("user_id", "user-1"), new("sub", "user-1") };
            if (admin) claims.Add(new Claim("email", AdminEmail));
            config = new Dictionary<string, string?>(config ?? new()) { ["Admin:Emails:0"] = AdminEmail };
            return new SolverController(db, new ConfigurationBuilder().AddInMemoryCollection(config).Build())
            {
                ControllerContext = new ControllerContext
                {
                    HttpContext = new DefaultHttpContext
                    {
                        User = new ClaimsPrincipal(new ClaimsIdentity(claims, "TestAuth")),
                    },
                },
            };
        }

        private static SolverCapabilitiesReport Body(JsonObject report, string watcherId = "m13001") => new()
        {
            WatcherId = watcherId,
            Solver = report["solver"]?.GetValue<string>(),
            Engine = report["engine"] is { } e ? JsonDocument.Parse(e.ToJsonString()).RootElement : null,
            Pipeline = report["pipeline"] is { } p ? JsonDocument.Parse(p.ToJsonString()).RootElement : null,
        };

        private static async Task<SolverCapabilities.Response> Get(SolverController c) =>
            Assert.IsType<SolverCapabilities.Response>(Assert.IsType<OkObjectResult>(await c.Get()).Value);

        /// <summary>
        /// The report's answer is where the API says something about itself:
        /// the layouts a documents solve may be published in. A worker
        /// publishes a street as one file only once it has read 2 there
        /// (watcher/ht_solve_watcher.py api_spot_layouts), so an API from
        /// before street files, which answers without the key, is sent a
        /// blob a document as it always was. Solve:Spots:StreetFiles = false
        /// is the way back with no deploy.
        /// </summary>
        [Theory]
        [InlineData(null, new[] { 1, 2 })]
        [InlineData("true", new[] { 1, 2 })]
        [InlineData("false", new[] { 1 })]
        public async Task TheAnswerToAReport_SaysWhichLayoutsAWorkerMayPublishIn(string? streetFiles, int[] layouts)
        {
            using var db = NewDb();
            var c = Controller(db, new Dictionary<string, string?> { [PloPublished.StreetFilesKey] = streetFiles });

            var answer = JsonSerializer.SerializeToNode(
                Assert.IsType<OkObjectResult>(await c.Report(Body(Report()))).Value)!.AsObject();
            // The names the worker reads, and the two it always had.
            Assert.Equal(new[] { "ok", "staleAfterSeconds", "spotLayouts" }, answer.Select(kv => kv.Key));
            Assert.True(answer["ok"]!.GetValue<bool>());
            Assert.Equal(layouts, answer["spotLayouts"]!.AsArray().Select(n => n!.GetValue<int>()));
        }

        [Fact]
        public async Task AWorkersReport_MakesTheSolverAvailable_AndIsKeptOncePerWorker()
        {
            using var db = NewDb();
            var c = Controller(db);

            Assert.False((await Get(c)).Available);

            Assert.IsType<OkObjectResult>(await c.Report(Body(Report())));
            var first = await db.SolverWorkerReports.AsNoTracking().SingleAsync();
            Assert.Equal("m13001", first.WatcherId);
            Assert.Equal("htsolver", first.Solver);

            var r = await Get(c);
            Assert.True(r.Available);
            Assert.True(r.Games.Single(g => g.Id == "nlhe").Enabled);

            // The repeat a minute later replaces the row and moves last-seen.
            await Task.Delay(5);
            Assert.IsType<OkObjectResult>(await c.Report(Body(Report())));
            var second = await db.SolverWorkerReports.AsNoTracking().SingleAsync();
            Assert.Equal(first.FirstSeenUtc, second.FirstSeenUtc);
            Assert.True(second.LastSeenUtc > first.LastSeenUtc);

            await c.Report(Body(Report(), watcherId: "second-box"));
            Assert.Equal(2, await db.SolverWorkerReports.CountAsync());
            Assert.Equal(2, (await Get(c)).Workers);
        }

        [Fact]
        public async Task AWorkerThatStopsReporting_GoesStale_OnTheConfiguredClock()
        {
            using var db = NewDb();
            await Controller(db).Report(Body(Report()));
            var row = await db.SolverWorkerReports.SingleAsync();
            row.LastSeenUtc = DateTimeOffset.UtcNow.AddSeconds(-90);
            await db.SaveChangesAsync();

            Assert.True((await Get(Controller(db))).Available);            // default: 300 s
            var strict = Controller(db, new() { [SolverCapabilities.StaleSecondsKey] = "60" });
            var r = await Get(strict);
            Assert.False(r.Available);
            Assert.Equal(60, r.StaleAfterSeconds);
        }

        [Fact]
        public async Task TheReportRoute_RefusesWhatIsNotAnHtsolverWorkersReport()
        {
            using var db = NewDb();
            var c = Controller(db);

            Assert.IsType<BadRequestObjectResult>(await c.Report(Body(Report(), watcherId: " ")));
            var pio = Body(Report());
            pio.Solver = "pio";
            Assert.IsType<BadRequestObjectResult>(await c.Report(pio));
            Assert.Equal(0, await db.SolverWorkerReports.CountAsync());

            // A report with no engine document is stored: it is how an old
            // engine build says so, and reads back as unavailable.
            var old = Body(Report());
            old.Engine = null;
            Assert.IsType<OkObjectResult>(await c.Report(old));
            Assert.False((await Get(c)).Available);
        }

        [Fact]
        public async Task Plo_IsOpenToAdmins_AndToEveryoneOnceTheSwitchIsOn()
        {
            using var db = NewDb();
            await Controller(db).Report(Body(Report()));
            static SolverCapabilities.GameOption Plo(SolverCapabilities.Response r) => r.Games.Single(g => g.Id == "plo");

            // Off unless set: drawn, switched off, and the API is the layer.
            var closed = Plo(await Get(Controller(db)));
            Assert.False(closed.Enabled);
            Assert.Equal(new[] { "api" }, closed.RestrictedBy);
            Assert.Equal(PloSolves.OffReason, closed.Reason);

            Assert.True(Plo(await Get(Controller(db, admin: true))).Enabled);
            Assert.True(Plo(await Get(Controller(db, new() { [PloSolves.EnabledKey] = "true" }))).Enabled);
            Assert.False(Plo(await Get(Controller(db, new() { [PloSolves.EnabledKey] = "nonsense" }))).Enabled);

            // Standalone solves rolled back to PioSOLVER: nobody, admin or not.
            var pio = Plo(await Get(Controller(db, new()
            {
                [SolverCapabilities.StandaloneSolverKey] = "pio",
                [PloSolves.EnabledKey] = "true",
            }, admin: true)));
            Assert.False(pio.Enabled);
            Assert.Equal(PloSolves.SolverReason, pio.Reason);
        }

        [Fact]
        public async Task ARecordedPloHand_IsOfferedToWhoeverTheUploadWouldTake()
        {
            using var db = NewDb();
            await Controller(db).Report(Body(Report()));
            static SolverCapabilities.Option Hand(SolverCapabilities.Response r) =>
                r.HandHistory.Games.Single(g => g.Id == "plo").Players.Single(p => p.Id == "2");

            // The same gate as the upload (PloSolves.Refusal for a hand), so
            // the recorder never offers what the API would then refuse.
            var closed = Hand(await Get(Controller(db)));
            Assert.False(closed.Enabled);
            Assert.Equal(PloSolves.OffReason, closed.Reason);
            Assert.True(Hand(await Get(Controller(db, admin: true))).Enabled);
            Assert.True(Hand(await Get(Controller(db, new() { [PloSolves.EnabledKey] = "true" }))).Enabled);

            // The hand-history switch closes it to everyone, admins included,
            // and /solver's Omaha stays open.
            var handsOff = await Get(Controller(db, new()
            {
                [PloSolves.EnabledKey] = "true",
                [PloSolves.HandHistoryKey] = "false",
            }, admin: true));
            Assert.False(Hand(handsOff).Enabled);
            Assert.Equal(PloSolves.HandsOffReason, Hand(handsOff).Reason);
            Assert.True(handsOff.Games.Single(g => g.Id == "plo").Enabled);
        }

        [Fact]
        public async Task TheStandaloneRouteSetting_DecidesWhichSolverIsDescribed()
        {
            using var db = NewDb();
            var c = Controller(db, new() { [SolverCapabilities.StandaloneSolverKey] = "pio" });
            var r = await Get(c);
            Assert.Equal("pio", r.Solver);
            Assert.True(r.Available);
        }
    }
}
