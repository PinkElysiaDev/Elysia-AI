#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>

namespace elysia::live2d {

/** Default loopback TCP port for elysia-live2d-executor per 63-plugin-live2d.md. */
inline constexpr std::uint16_t DEFAULT_LIVE2D_EXECUTOR_PORT = 19276;

/** Environment variable fallback for the WebSocket Bearer authentication token. */
inline constexpr const char* LIVE2D_TOKEN_ENV_VAR = "ELYSIA_LIVE2D_TOKEN";

/** Parsed command-line configuration for elysia-live2d-executor. */
struct CliOptions {
  std::uint16_t port = DEFAULT_LIVE2D_EXECUTOR_PORT;
  std::string bearerToken;
  std::filesystem::path modelsDir;
  std::filesystem::path stageBackgroundDir;
  bool isHeadless = false;
  bool isHelpRequested = false;
};

/** Outcome of parsing live2d-executor command-line arguments. */
struct CliParseResult {
  std::optional<CliOptions> options;
  std::string errorMessage;

  /** Returns true iff CLI arguments parsed cleanly. */
  bool hasOptions() const noexcept { return options.has_value(); }
};

/**
 * Parses CLI options for elysia-live2d-executor.
 * Supports --port, --token, --models-dir, --bg-dir, --headless, and --help.
 *
 * @param argc Argument count from main().
 * @param argv Argument vector from main().
 * @return Validated CliOptions or descriptive error message.
 */
CliParseResult parseCliOptions(int argc, const char* const* argv);

/**
 * Formats CLI usage documentation suitable for terminal display.
 *
 * @return Multi-line CLI help string.
 */
std::string formatCliUsage();

}  // namespace elysia::live2d
