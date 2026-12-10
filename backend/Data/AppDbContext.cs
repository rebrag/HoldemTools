// Data/AppDbContext.cs
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Models;

namespace PokerRangeAPI2.Data
{
    public class AppDbContext : DbContext
    {
        public AppDbContext(DbContextOptions<AppDbContext> options)
            : base(options)
        {
        }

        public DbSet<BankrollSession> BankrollSessions { get; set; } = default!;

        public DbSet<HandHistory> HandHistories { get; set; } = default!;

        public DbSet<SolveJob> SolveJobs { get; set; } = default!;

        public DbSet<HiddenSolution> HiddenSolutions { get; set; } = default!;

        public DbSet<SolverWorkerReport> SolverWorkerReports { get; set; } = default!;

        public DbSet<Player> Players { get; set; } = default!;

        public DbSet<EngineCompareJob> EngineCompareJobs { get; set; } = default!;

        public DbSet<RangeFolder> RangeFolders { get; set; } = default!;

        public DbSet<SavedRange> SavedRanges { get; set; } = default!;

        public DbSet<TreeFolder> TreeFolders { get; set; } = default!;

        public DbSet<SavedTree> SavedTrees { get; set; } = default!;

        public DbSet<SolveGroup> SolveGroups { get; set; } = default!;

        public DbSet<SolveGroupMember> SolveGroupMembers { get; set; } = default!;

        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            base.OnModelCreating(modelBuilder);

            modelBuilder.Entity<BankrollSession>(entity =>
            {
                entity.Property(e => e.BuyIn)
                    .HasPrecision(18, 2);

                entity.Property(e => e.CashOut)
                    .HasPrecision(18, 2);

                entity.Property(e => e.Profit)
                    .HasPrecision(18, 2);
            });

            modelBuilder.Entity<HandHistory>(entity =>
            {
                // Bounded so it can be indexed (SQL Server can't index nvarchar(max)).
                entity.Property(e => e.UserId)
                    .HasMaxLength(128);

                // RawText is left as nvarchar(max) so full hand histories fit.
                entity.HasIndex(e => e.UserId);
                entity.HasIndex(e => e.SessionId);

                // Public share token: bounded so it can be indexed, and uniquely
                // indexed for fast token -> hand lookups on the public GET route.
                // Filtered so many unshared hands (ShareToken == null) don't collide.
                entity.Property(e => e.ShareToken)
                    .HasMaxLength(64);
                entity.HasIndex(e => e.ShareToken)
                    .IsUnique()
                    .HasFilter("[ShareToken] IS NOT NULL");

                // Optional FK to a bankroll session. Deleting a session unlinks its
                // hands (sets SessionId null) rather than deleting the hands.
                entity.HasOne(e => e.Session)
                    .WithMany()
                    .HasForeignKey(e => e.SessionId)
                    .OnDelete(DeleteBehavior.SetNull);
            });

            modelBuilder.Entity<SolveJob>(entity =>
            {
                // Every string bounded (SQL Server can't index nvarchar(max));
                // only Error is wide, and it is never indexed.
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Type).HasMaxLength(16);
                entity.Property(e => e.BlobPath).HasMaxLength(512);
                entity.Property(e => e.Folder).HasMaxLength(200);
                entity.Property(e => e.LineKey).HasMaxLength(200);
                entity.Property(e => e.ActingPos).HasMaxLength(16);
                entity.Property(e => e.Board).HasMaxLength(12);
                entity.Property(e => e.Status).HasMaxLength(16);
                entity.Property(e => e.Error).HasMaxLength(2000);
                entity.Property(e => e.WatcherId).HasMaxLength(64);
                entity.Property(e => e.ResultStacks).HasMaxLength(200);
                entity.Property(e => e.ResultNodeName).HasMaxLength(200);

                // Default 'pio' in the database too, so rows inserted by an
                // API build that predates the column still route to Pio.
                entity.Property(e => e.Solver)
                    .HasMaxLength(16)
                    .HasDefaultValue(SolveJobSolver.Pio);

                // Default 'sim' in the database too, so rows inserted by an API
                // build that predates the column are the shared kind they
                // always were. The migration back-fills hand-history rows.
                entity.Property(e => e.Kind)
                    .HasMaxLength(16)
                    .HasDefaultValue(SolveJobKind.Sim);
                entity.Property(e => e.Label).HasMaxLength(80);

                // Default 'nlhe' in the database too: every row from before the
                // column, and every row an older API build inserts, is one.
                entity.Property(e => e.Game)
                    .HasMaxLength(16)
                    .HasDefaultValue(SolveJobGame.Nlhe);

                // Default 2 in the database too: every row from before the
                // column, and every row an older API build inserts, is heads-up.
                entity.Property(e => e.Seats).HasDefaultValue(2);

                entity.HasIndex(e => e.UserId);

                // The stale-claim sweep (Status only).
                entity.HasIndex(e => new { e.Status, e.Priority, e.CreatedAtUtc });

                // Drives the per-solver claim ordering (one solver's Queued
                // jobs, priority desc, oldest first) and the per-solver
                // queue-position counts.
                entity.HasIndex(e => new { e.Solver, e.Status, e.Priority, e.CreatedAtUtc });

                // Optional FK to the recorded hand this solve came from.
                // Deleting the hand unlinks the job (the solved board stays in
                // the library) rather than deleting solve history.
                entity.HasOne(e => e.HandHistory)
                    .WithMany()
                    .HasForeignKey(e => e.HandHistoryId)
                    .OnDelete(DeleteBehavior.SetNull);

                // Resolves an index entry back to its job: the library overlay
                // looks boards up by their manifest coordinates.
                entity.HasIndex(e => new { e.ResultStacks, e.ResultNodeName, e.Board });
            });

            modelBuilder.Entity<SolverWorkerReport>(entity =>
            {
                // One row per worker, replaced on every report.
                entity.HasKey(e => e.WatcherId);
                entity.Property(e => e.WatcherId).HasMaxLength(64);
                entity.Property(e => e.Solver).HasMaxLength(16);
            });

            modelBuilder.Entity<EngineCompareJob>(entity =>
            {
                // Every indexable string bounded (SQL Server can't index
                // nvarchar(max)); ConfigJson and Error are wide, never indexed.
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Mode).HasMaxLength(16);
                // 32, not 12: a multiway row's label carries the seat count as
                // well as the board ("4-way 9c5dJc7s9h" is 16), because a board
                // alone does not say which of these a row is. 12 fit a bare
                // 5-card board and nothing more.
                entity.Property(e => e.Board).HasMaxLength(32);
                entity.Property(e => e.Status).HasMaxLength(16);
                entity.Property(e => e.Error).HasMaxLength(2000);
                entity.Property(e => e.WatcherId).HasMaxLength(64);
                entity.Property(e => e.ResultBlobPath).HasMaxLength(512);
                entity.Property(e => e.HtResultBlobPath).HasMaxLength(512);
                entity.Property(e => e.PioResultBlobPath).HasMaxLength(512);
                entity.Property(e => e.SampledResultBlobPath).HasMaxLength(512);

                // The engine caps solve.id at 64 chars; a solve key is a
                // 64-hex SHA-256. Both are looked up when a lineage's newer
                // result supersedes its older ones.
                entity.Property(e => e.SolveId).HasMaxLength(64);
                entity.Property(e => e.SolveKey).HasMaxLength(64);
                entity.HasIndex(e => new { e.UserId, e.SolveId });
                entity.Property(e => e.ResultStacks).HasMaxLength(200);
                entity.Property(e => e.ResultNodeName).HasMaxLength(200);
                entity.Property(e => e.TimingsJson).HasMaxLength(4000);
                entity.Property(e => e.PlanJson).HasMaxLength(16000);

                entity.HasIndex(e => e.UserId);
                // Drives the claim ordering (Queued, oldest first).
                entity.HasIndex(e => new { e.Status, e.CreatedAtUtc });
            });

            modelBuilder.Entity<Player>(entity =>
            {
                // Every indexable string bounded (SQL Server can't index nvarchar(max)).
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);
                entity.Property(e => e.Notes).HasMaxLength(4000);
                entity.Property(e => e.PhotoPath).HasMaxLength(512);
                entity.Property(e => e.PhotoContentType).HasMaxLength(64);

                // The only query shape is "all my players".
                entity.HasIndex(e => e.UserId);

                // Deliberately NO unique index on (UserId, Name): duplicate names
                // are a feature - identity is the row, never the name.
            });

            modelBuilder.Entity<RangeFolder>(entity =>
            {
                // Every indexable string bounded (SQL Server can't index nvarchar(max)).
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);

                // The only query shape is "the whole library for this user".
                entity.HasIndex(e => e.UserId);

                // Self-reference, and deliberately Restrict rather than Cascade:
                // SQL Server refuses a cascade on a self-referencing FK (it sees
                // multiple cascade paths) and the migration would fail on deploy
                // rather than locally. The controller deletes a folder's subtree
                // explicitly, which is also where the "and its ranges" half of
                // that decision has to live anyway.
                entity.HasOne<RangeFolder>()
                    .WithMany()
                    .HasForeignKey(e => e.ParentId)
                    .OnDelete(DeleteBehavior.Restrict);
            });

            modelBuilder.Entity<SavedRange>(entity =>
            {
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);
                // 169 classes at worst ~7 chars each; bounded well clear of that
                // and never indexed.
                entity.Property(e => e.Weights).HasMaxLength(4000);

                entity.HasIndex(e => e.UserId);

                // Restrict for the same reason as above: the controller moves a
                // deleted folder's ranges explicitly rather than letting the
                // database decide whether they die with it. They do not - a
                // deleted folder's ranges fall back to the library root, because
                // losing a painted range to a mis-clicked folder delete is a far
                // worse outcome than an untidy root.
                entity.HasOne<RangeFolder>()
                    .WithMany()
                    .HasForeignKey(e => e.FolderId)
                    .OnDelete(DeleteBehavior.Restrict);
            });

            // The saved-tree library mirrors the saved-range one exactly - same
            // bounds, same self-referencing Restrict, same "a deleted folder's
            // contents fall back to the root" contract. See the RangeFolder /
            // SavedRange blocks above for why each of those is the way it is.
            modelBuilder.Entity<TreeFolder>(entity =>
            {
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);

                entity.HasIndex(e => e.UserId);

                entity.HasOne<TreeFolder>()
                    .WithMany()
                    .HasForeignKey(e => e.ParentId)
                    .OnDelete(DeleteBehavior.Restrict);
            });

            modelBuilder.Entity<SavedTree>(entity =>
            {
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);
                // Two full 169-class ranges serialize to a few KB of Pio tokens;
                // this is well clear of that and is never indexed.
                entity.Property(e => e.Config).HasMaxLength(16000);

                entity.HasIndex(e => e.UserId);

                entity.HasOne<TreeFolder>()
                    .WithMany()
                    .HasForeignKey(e => e.FolderId)
                    .OnDelete(DeleteBehavior.Restrict);
            });

            // Saved rotations for the /multiway session simulator. A member is
            // its own row so the job reference is a real foreign key - see the
            // model for why groups point at jobs rather than at solve ids.
            modelBuilder.Entity<SolveGroup>(entity =>
            {
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Name).HasMaxLength(100);

                // The only query shape is "all my groups".
                entity.HasIndex(e => e.UserId);

                entity.HasMany(e => e.Members)
                    .WithOne()
                    .HasForeignKey(m => m.GroupId)
                    .OnDelete(DeleteBehavior.Cascade);
            });

            modelBuilder.Entity<SolveGroupMember>(entity =>
            {
                // A deleted job leaves every group it was in, by cascade: a
                // slot pointing at nothing has no result to play. Superseding
                // (the newer result of the same lineage) re-points the slot
                // instead, in the watcher's report handler.
                entity.HasOne<EngineCompareJob>()
                    .WithMany()
                    .HasForeignKey(m => m.JobId)
                    .OnDelete(DeleteBehavior.Cascade);

                // Drives both "re-point every slot holding this job" and the
                // job-side cascade.
                entity.HasIndex(e => e.JobId);
            });

            modelBuilder.Entity<HiddenSolution>(entity =>
            {
                entity.Property(e => e.UserId).HasMaxLength(128);
                entity.Property(e => e.Stacks).HasMaxLength(200);
                entity.Property(e => e.NodeName).HasMaxLength(200);
                entity.Property(e => e.Board).HasMaxLength(12);

                // One row per (viewer, board): hiding twice is a no-op, and the
                // library overlay probes this set on every read.
                entity.HasIndex(e => new { e.UserId, e.Stacks, e.NodeName, e.Board })
                    .IsUnique();
            });
        }
    }
}
