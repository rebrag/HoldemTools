// Tests/BankrollAuthTests.cs
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Security.Claims;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    // A bankroll belongs to the uid in the verified token. These hold that
    // nobody else can list, read, edit or delete it, and that a session is
    // always written under the caller's own uid.
    public class BankrollAuthTests
    {
        private static AppDbContext NewDb() =>
            new AppDbContext(
                new DbContextOptionsBuilder<AppDbContext>()
                    .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString())
                    .Options);

        /// <summary>The controller as called by uid, or with no identity for null.</summary>
        internal static BankrollController ControllerFor(AppDbContext db, string? uid) =>
            new BankrollController(db)
            {
                ControllerContext = new ControllerContext
                {
                    HttpContext = new DefaultHttpContext
                    {
                        User = new ClaimsPrincipal(uid == null
                            ? new ClaimsIdentity()
                            : new ClaimsIdentity(new[] { new Claim("user_id", uid) }, "TestAuth")),
                    },
                },
            };

        private static async Task<BankrollSession> Seed(AppDbContext db, string uid, decimal profit = 100m)
        {
            var session = new BankrollSession { Id = Guid.NewGuid(), UserId = uid, Profit = profit };
            db.BankrollSessions.Add(session);
            await db.SaveChangesAsync();
            return session;
        }

        private static BankrollController.CreateBankrollSessionDto Dto(decimal profit) =>
            new BankrollController.CreateBankrollSessionDto { Profit = profit };

        [Fact]
        public async Task List_ReturnsOnlyTheCallersSessions()
        {
            using var db = NewDb();
            var mine = await Seed(db, "u1");
            await Seed(db, "u2");

            var ok = Assert.IsType<OkObjectResult>((await ControllerFor(db, "u1").GetSessions()).Result);

            var only = Assert.Single(Assert.IsAssignableFrom<IEnumerable<BankrollSession>>(ok.Value));
            Assert.Equal(mine.Id, only.Id);
        }

        [Fact]
        public async Task AnotherUsersSession_IsNotFound_AndUntouched()
        {
            using var db = NewDb();
            var theirs = await Seed(db, "u2", profit: 100m);
            var me = ControllerFor(db, "u1");

            Assert.IsType<NotFoundResult>((await me.GetSessionById(theirs.Id)).Result);
            Assert.IsType<NotFoundResult>((await me.UpdateSession(theirs.Id, Dto(-999m))).Result);
            Assert.IsType<NotFoundResult>(await me.DeleteSession(theirs.Id));

            db.ChangeTracker.Clear();
            Assert.Equal(100m, (await db.BankrollSessions.SingleAsync()).Profit);
        }

        [Fact]
        public async Task Owner_CanCreateReadEditAndDelete()
        {
            using var db = NewDb();
            var me = ControllerFor(db, "u1");

            var created = Assert.IsType<BankrollSession>(
                Assert.IsType<OkObjectResult>((await me.CreateSession(Dto(50m))).Result).Value);
            Assert.Equal("u1", created.UserId);

            Assert.IsType<OkObjectResult>((await me.GetSessionById(created.Id)).Result);
            Assert.IsType<OkObjectResult>((await me.UpdateSession(created.Id, Dto(75m))).Result);
            db.ChangeTracker.Clear();
            var stored = await db.BankrollSessions.SingleAsync();
            Assert.Equal(75m, stored.Profit);
            Assert.Equal("u1", stored.UserId);

            Assert.IsType<NoContentResult>(await me.DeleteSession(created.Id));
            Assert.Empty(db.BankrollSessions);
        }

        [Fact]
        public async Task NoIdentity_IsUnauthorized_Everywhere()
        {
            using var db = NewDb();
            var session = await Seed(db, "u1");
            var nobody = ControllerFor(db, null);

            Assert.IsType<UnauthorizedResult>((await nobody.GetSessions()).Result);
            Assert.IsType<UnauthorizedResult>((await nobody.GetSessionById(session.Id)).Result);
            Assert.IsType<UnauthorizedResult>((await nobody.CreateSession(Dto(1m))).Result);
            Assert.IsType<UnauthorizedResult>((await nobody.UpdateSession(session.Id, Dto(1m))).Result);
            Assert.IsType<UnauthorizedResult>(await nobody.DeleteSession(session.Id));
            Assert.Single(db.BankrollSessions);
        }

        // The homepage warms the database for signed-out visitors, so exactly
        // the two endpoints that touch nobody's data stay open.
        [Fact]
        public void OnlyWarmupAndPing_AreAnonymous()
        {
            var type = typeof(BankrollController);
            Assert.NotNull(type.GetCustomAttribute<AuthorizeAttribute>());

            var open = type.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
                .Where(m => m.GetCustomAttribute<AllowAnonymousAttribute>() != null)
                .Select(m => m.Name)
                .OrderBy(n => n, StringComparer.Ordinal);
            Assert.Equal(
                new[] { nameof(BankrollController.Ping), nameof(BankrollController.WarmupSql) }, open);
        }
    }
}
