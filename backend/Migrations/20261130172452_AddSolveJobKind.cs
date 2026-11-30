using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GTOLiteAPI.Migrations
{
    /// <inheritdoc />
    public partial class AddSolveJobKind : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "Kind",
                table: "SolveJobs",
                type: "nvarchar(16)",
                maxLength: 16,
                nullable: false,
                defaultValue: "sim");

            migrationBuilder.AddColumn<string>(
                name: "Label",
                table: "SolveJobs",
                type: "nvarchar(80)",
                maxLength: 80,
                nullable: true);

            // Every existing row came from a sim or a recorded hand, and seat
            // metadata is what told them apart: back-fill the recorded hands.
            // (The API also reads HasSeatMeta beside Kind wherever privacy
            // depends on it, so a row an older build inserts after this runs,
            // with the default above, is still treated as a hand.)
            migrationBuilder.Sql(
                "UPDATE SolveJobs SET Kind = 'handHistory' WHERE HasSeatMeta = 1 AND Kind = 'sim';");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "Kind",
                table: "SolveJobs");

            migrationBuilder.DropColumn(
                name: "Label",
                table: "SolveJobs");
        }
    }
}
