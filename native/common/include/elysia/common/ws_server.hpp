#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

namespace elysia::common {

/** Maximum permitted HTTP upgrade header block size in bytes. */
inline constexpr std::size_t MAX_HTTP_HEADER_BYTES = 16 * 1024;

/** Maximum permitted reassembled WebSocket message payload size in bytes (24 MiB). */
inline constexpr std::size_t MAX_WS_MESSAGE_BYTES = 24 * 1024 * 1024;

/** Response returned by a WebSocket text message handler. */
struct WsMessageResponse {
  std::optional<std::string> replyText;
  std::function<void()> afterSend;
};

/** Callback invoked when an authenticated client sends a complete WebSocket text message. */
using WsTextMessageHandler =
    std::function<WsMessageResponse(std::uint64_t sessionId, std::string_view message)>;

/** Configuration for the loopback-only RFC 6455 WebSocket server. */
struct WsServerConfig {
  std::uint16_t port = 0;
  std::string expectedBearerToken;
  WsTextMessageHandler onTextMessage;
};

/**
 * Minimal cross-platform RFC 6455 WebSocket server strictly bound to 127.0.0.1
 * with constant-time Authorization: Bearer token validation during HTTP Upgrade.
 */
class WsServer {
 public:
  /**
   * Constructs a server with the given bind port, Bearer secret, and message handler.
   *
   * @param config Server configuration parameters.
   */
  explicit WsServer(WsServerConfig config);

  /** Stops the server and joins all background threads before destruction. */
  ~WsServer();

  WsServer(const WsServer&) = delete;
  WsServer& operator=(const WsServer&) = delete;

  /**
   * Binds 127.0.0.1:<port>, begins listening, and launches the accept thread.
   *
   * @return Empty string on success, or a diagnostic error message on failure.
   */
  std::string start();

  /**
   * Stops accepting new connections, closes active sessions cleanly, and joins all threads.
   * Safe to invoke multiple times.
   */
  void stop();

  /**
   * Returns the actual TCP port bound on 127.0.0.1 (useful when configured port is 0).
   *
   * @return Bound loopback port number.
   */
  std::uint16_t getBoundPort() const noexcept { return boundPort_.load(std::memory_order_acquire); }

  /**
   * Returns the current number of active authenticated WebSocket client sessions.
   *
   * @return Active session count.
   */
  std::size_t getClientCount() const;

  /**
   * Sends a WebSocket text frame to every currently authenticated client session.
   *
   * @param text UTF-8 text payload to broadcast.
   */
  void broadcastText(std::string_view text);

  /**
   * Sends a WebSocket text frame to a specific client session if still connected.
   *
   * @param sessionId Target session identifier.
   * @param text UTF-8 text payload to send.
   */
  void sendText(std::uint64_t sessionId, std::string_view text);

 private:
  struct ClientSession;
  struct ClientWorker;

  void runAcceptLoop();
  void runClientSession(std::shared_ptr<ClientSession> session,
                        std::shared_ptr<std::atomic<bool>> isFinished);
  void removeClientSession(std::uint64_t sessionId);
  void reapFinishedWorkersLocked();

  WsServerConfig config_;
  std::atomic<bool> isRunning_{false};
  std::atomic<std::uint16_t> boundPort_{0};
  std::atomic<std::uint64_t> nextSessionId_{1};

  std::intptr_t listenSocket_ = -1;
  std::thread acceptThread_;

  mutable std::mutex clientsMutex_;
  std::unordered_map<std::uint64_t, std::shared_ptr<ClientSession>> authenticatedClients_;
  std::vector<ClientWorker> clientWorkers_;
};

}  // namespace elysia::common
