// Controllers/BankrollController.cs
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    [Authorize] // every session endpoint requires a verified Firebase ID token
    public class BankrollController : ControllerBase
    {
        private readonly AppDbContext _db;

        public BankrollController(AppDbContext db)
        {
            _db = db;
        }

        // The caller's own session, or null. Someone else's session is reported
        // exactly like one that does not exist.
        private Task<BankrollSession?> FindOwnedAsync(Guid id, string uid) =>
            _db.BankrollSessions.FirstOrDefaultAsync(s => s.Id == id && s.UserId == uid);

        // --- NEW WARMUP ENDPOINT ---
        // Matches GET /api/warmup/sql from Homepage.tsx, which signed-out
        // visitors load too.
        [HttpGet("/api/warmup/sql")]
        [AllowAnonymous]
        public async Task<IActionResult> WarmupSql()
        {
            try
            {
                // Executes a lightweight query to wake up the database and prime EF Core
                await _db.Database.ExecuteSqlRawAsync("SELECT 1");
                return Ok(new { warmed = true, timestamp = DateTime.UtcNow });
            }
            catch (Exception)
            {
                // Homepage.tsx expects a best-effort result; 
                // We return a 500 but the frontend .catch() will ignore it.
                return StatusCode(500, "Warmup failed");
            }
        }

        // GET /api/bankroll - the caller's sessions. A userId in the query,
        // which older clients send, is ignored.
        [HttpGet]
        public async Task<ActionResult<IEnumerable<BankrollSession>>> GetSessions()
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();

            var sessions = await _db.BankrollSessions
                .Where(s => s.UserId == uid)
                .OrderBy(s => s.Start)
                .ToListAsync();

            return Ok(sessions);
        }

        // GET /api/bankroll/ping
        [HttpGet("ping")]
        [AllowAnonymous]
        public ActionResult<string> Ping()
        {
            return Ok("bankroll ok");
        }

        // GET /api/bankroll/{id}
        [HttpGet("{id:guid}")]
        public async Task<ActionResult<BankrollSession>> GetSessionById(Guid id)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();

            var session = await FindOwnedAsync(id, uid);
            if (session == null)
            {
                return NotFound();
            }

            return Ok(session);
        }

        // Links the user's unlinked hands whose server-stamped CreatedAt falls
        // inside this session's [Start, End] window. Fill-only: hands already
        // linked to a session are never re-linked or unlinked, so explicit
        // attachments survive later edits to the session's times. Callers commit
        // via their own SaveChangesAsync.
        private async Task LinkHandsBySessionWindowAsync(BankrollSession session)
        {
            if (session.Start is not DateTimeOffset start || session.End is not DateTimeOffset end)
            {
                return;
            }

            var hands = await _db.HandHistories
                .Where(h => h.UserId == session.UserId
                            && h.SessionId == null
                            && h.CreatedAt >= start
                            && h.CreatedAt <= end)
                .ToListAsync();

            foreach (var hand in hands)
            {
                hand.SessionId = session.Id;
            }
        }

        // DTO used for both create & update. It carries no owner: that is always
        // the verified token's uid.
        public class CreateBankrollSessionDto
        {
            public string? Type { get; set; }

            public DateTimeOffset? Start { get; set; }
            public DateTimeOffset? End { get; set; }

            public double? Hours { get; set; }

            public string? Location { get; set; }
            public string? Game { get; set; }
            public string? Blinds { get; set; }

            public decimal? BuyIn { get; set; }
            public decimal? CashOut { get; set; }

            public decimal? Profit { get; set; }
        }

        // POST /api/bankroll
        [HttpPost]
        public async Task<ActionResult<BankrollSession>> CreateSession([FromBody] CreateBankrollSessionDto dto)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();

            if (dto == null)
            {
                return BadRequest("Body is required.");
            }

            decimal? profit = dto.Profit;
            if (!profit.HasValue && dto.BuyIn.HasValue && dto.CashOut.HasValue)
            {
                profit = dto.CashOut.Value - dto.BuyIn.Value;
            }

            if (!profit.HasValue)
            {
                return BadRequest("Profit is required, or both BuyIn and CashOut must be provided.");
            }

            var entity = new BankrollSession
            {
                Id = Guid.NewGuid(),
                UserId = uid, // from the token, never the body
                Type = string.IsNullOrWhiteSpace(dto.Type) ? "Cash" : dto.Type.Trim(),
                Start = dto.Start,
                End = dto.End,
                Hours = dto.Hours,
                Location = string.IsNullOrWhiteSpace(dto.Location) ? null : dto.Location.Trim(),
                Game = string.IsNullOrWhiteSpace(dto.Game) ? null : dto.Game.Trim(),
                Blinds = string.IsNullOrWhiteSpace(dto.Blinds) ? null : dto.Blinds.Trim(),
                BuyIn = dto.BuyIn,
                CashOut = dto.CashOut,
                Profit = profit.Value
            };

            _db.BankrollSessions.Add(entity);
            // Hands recorded while this session was in progress (e.g. on
            // /hand-history/create during a live draft) exist with no SessionId;
            // adopt them now that the session has a real id and an end time.
            await LinkHandsBySessionWindowAsync(entity);
            await _db.SaveChangesAsync();

            return Ok(entity);
        }

        // PUT /api/bankroll/{id}
        [HttpPut("{id:guid}")]
        public async Task<ActionResult<BankrollSession>> UpdateSession(
            Guid id,
            [FromBody] CreateBankrollSessionDto dto)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();

            if (dto == null)
            {
                return BadRequest("Body is required.");
            }

            var entity = await FindOwnedAsync(id, uid);
            if (entity == null)
            {
                return NotFound();
            }

            if (!string.IsNullOrWhiteSpace(dto.Type))
            {
                entity.Type = dto.Type.Trim();
            }

            entity.Start = dto.Start;
            entity.End = dto.End;
            entity.Hours = dto.Hours;
            entity.Location = string.IsNullOrWhiteSpace(dto.Location) ? null : dto.Location.Trim();
            entity.Game = string.IsNullOrWhiteSpace(dto.Game) ? null : dto.Game.Trim();
            entity.Blinds = string.IsNullOrWhiteSpace(dto.Blinds) ? null : dto.Blinds.Trim();
            entity.BuyIn = dto.BuyIn;
            entity.CashOut = dto.CashOut;

            decimal? profit = dto.Profit;
            if (!profit.HasValue && dto.BuyIn.HasValue && dto.CashOut.HasValue)
            {
                profit = dto.CashOut.Value - dto.BuyIn.Value;
            }

            if (profit.HasValue)
            {
                entity.Profit = profit.Value;
            }

            // Edited times may widen the window over hands recorded outside the
            // old one; adopt any still-unlinked matches (never unlink).
            await LinkHandsBySessionWindowAsync(entity);
            await _db.SaveChangesAsync();
            return Ok(entity);
        }

        // DELETE /api/bankroll/{id}
        [HttpDelete("{id:guid}")]
        public async Task<IActionResult> DeleteSession(Guid id)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();

            var session = await FindOwnedAsync(id, uid);
            if (session == null)
            {
                return NotFound();
            }

            _db.BankrollSessions.Remove(session);
            await _db.SaveChangesAsync();
            return NoContent();
        }
    }
}