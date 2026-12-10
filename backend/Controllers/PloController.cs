using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;

namespace PokerRangeAPI2.Controllers
{
    // api/plo: a solved Pot-Limit Omaha spot, a decision at a time. Everything
    // it does is SpotDocumentsController's; this names the route and the game.
    // /solutions/plo reads it, and it answers "no such solve" for a job of
    // any other game.
    [ApiController]
    [Route("api/plo")]
    [Authorize]
    public class PloController : SpotDocumentsController
    {
        public PloController(
            EngineSpotLibrary spots, AppDbContext db, PloSolveLibrary published, PloStreetRequests streets)
            : base(spots, db, published, streets) { }

        protected override string? Game => SolveJobGame.Plo;
    }

    // api/spots: the same endpoints over EVERY job that is published as
    // per-decision documents (SolveJobGame.IsDocuments), whatever its game.
    // /solutions/multiway reads a hold'em flop of three or more players here.
    // Such a solve has three documents a decision - next-actions, the range
    // report and the acting seat's whole range - and no per-action hand list,
    // so `POST api/spots/solutions` refuses it by name.
    [ApiController]
    [Route("api/spots")]
    [Authorize]
    public class SpotsController : SpotDocumentsController
    {
        public SpotsController(
            EngineSpotLibrary spots, AppDbContext db, PloSolveLibrary published, PloStreetRequests streets)
            : base(spots, db, published, streets) { }

        protected override string? Game => null;
    }
}
