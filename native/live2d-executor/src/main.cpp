#include "elysia/common/shutdown_signal.hpp"
#include "elysia/common/ws_server.hpp"
#include "elysia/live2d/cli_options.hpp"
#include "elysia/live2d/live2d_engine.hpp"
#include "elysia/live2d/live2d_rpc_handler.hpp"
#include "elysia/live2d/render_backend.hpp"

#include <chrono>
#include <iostream>

namespace {

constexpr int EXIT_SUCCESS_CODE = 0;
constexpr int EXIT_FAILURE_CODE = 1;
constexpr int SHUTDOWN_POLL_INTERVAL_MS = 50;

int runExecutorServer(const elysia::live2d::CliOptions& options) {
  elysia::common::installShutdownSignalHandlers();

  auto backend = elysia::live2d::createRenderBackend(options.isHeadless);
  elysia::live2d::Live2dEngine engine(std::move(backend), options.modelsDir,
                                      options.stageBackgroundDir);
  elysia::live2d::Live2dRpcHandler rpcHandler(engine, elysia::common::requestGracefulShutdown);
  elysia::common::WsServerConfig wsConfig{
      options.port,
      options.bearerToken,
      [&rpcHandler](std::uint64_t sessionId, std::string_view message) {
        return rpcHandler.handleTextMessage(sessionId, message);
      },
  };

  elysia::common::WsServer wsServer(std::move(wsConfig));
  engine.setNotificationSink(
      [&wsServer](std::string_view notificationJson) { wsServer.broadcastText(notificationJson); });

  const std::string engineError = engine.start();
  if (!engineError.empty()) {
    engine.setNotificationSink({});
    std::cerr << "[elysia-live2d-executor] Render backend failed to start: " << engineError << "\n";
    return EXIT_FAILURE_CODE;
  }

  const std::string wsError = wsServer.start();
  if (!wsError.empty()) {
    engine.setNotificationSink({});
    engine.stop();
    std::cerr << "[elysia-live2d-executor] WebSocket server failed to start: " << wsError << "\n";
    return EXIT_FAILURE_CODE;
  }

  std::cerr << "[elysia-live2d-executor] listening on 127.0.0.1:" << wsServer.getBoundPort()
            << " backend=" << engine.getBackendName() << std::endl;

  while (!elysia::common::hasShutdownBeenRequested()) {
    elysia::common::waitForShutdownRequest(std::chrono::milliseconds(SHUTDOWN_POLL_INTERVAL_MS));
  }

  engine.setNotificationSink({});
  wsServer.stop();
  engine.stop();
  return EXIT_SUCCESS_CODE;
}

}  // namespace

int main(int argc, char* argv[]) {
  const auto cliResult = elysia::live2d::parseCliOptions(argc, argv);
  if (!cliResult.hasOptions()) {
    std::cerr << "[elysia-live2d-executor] " << cliResult.errorMessage << "\n"
              << elysia::live2d::formatCliUsage();
    return EXIT_FAILURE_CODE;
  }
  if (cliResult.options->isHelpRequested) {
    std::cout << elysia::live2d::formatCliUsage();
    return EXIT_SUCCESS_CODE;
  }
  return runExecutorServer(*cliResult.options);
}
