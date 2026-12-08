#pragma once

#include "elysia/common/json_rpc.hpp"
#include "elysia/common/ws_server.hpp"
#include "elysia/live2d/live2d_engine.hpp"

#include <cstdint>
#include <functional>
#include <string_view>

namespace elysia::live2d {

/** Protocol version advertised in system.hello per 63-plugin-live2d.md. */
inline constexpr int LIVE2D_EXECUTOR_PROTOCOL_VERSION = 1;

/** Canonical role string advertised in system.hello per 63-plugin-live2d.md. */
inline constexpr std::string_view LIVE2D_EXECUTOR_ROLE = "live2d-executor";

/** Domain JSON-RPC error code when a Live2D asset exceeds hard resource limits. */
inline constexpr int JSONRPC_RESOURCE_LIMIT = -32004;

/**
 * JSON-RPC 2.0 method dispatcher mapping 63-plugin-live2d.md §3.1 RPC methods and
 * one-way notifications onto Live2dEngine operations.
 */
class Live2dRpcHandler {
 public:
  /**
   * Constructs a Live2D RPC handler backed by engine and a post-reply shutdown hook.
   *
   * @param engine Thread-safe Live2D engine coordinator.
   * @param onShutdownRequested Callback triggered after sending system.shutdown reply.
   */
  Live2dRpcHandler(Live2dEngine& engine, std::function<void()> onShutdownRequested);

  /**
   * Parses and executes a single incoming JSON-RPC 2.0 WebSocket text message.
   * Supports both request/response calls and one-way notifications (e.g. live2d.lipSync).
   *
   * @param sessionId Authenticated WebSocket session identifier.
   * @param rawMessage Raw UTF-8 JSON-RPC message text.
   * @return Optional reply payload and post-send shutdown action.
   */
  common::WsMessageResponse handleTextMessage(std::uint64_t sessionId, std::string_view rawMessage);

 private:
  common::WsMessageResponse dispatchRequest(const common::JsonRpcRequest& req);
  common::WsMessageResponse buildReply(const common::JsonRpcRequest& req,
                                       common::JsonValue result,
                                       std::function<void()> afterSend = {});
  common::WsMessageResponse buildErrorReply(const common::JsonRpcRequest& req,
                                            int errorCode,
                                            std::string_view message);

  common::WsMessageResponse handleHello(const common::JsonRpcRequest& req);
  common::WsMessageResponse handlePing(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleShutdown(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleLoad(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleStatus(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleList(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleLoadExtra(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleExpression(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleResetExpression(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleMotion(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleLipSync(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleTransform(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleSetStage(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleWindowApply(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleLock(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleDisplayShow(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleSetEnv(const common::JsonRpcRequest& req);

  Live2dEngine& engine_;
  std::function<void()> onShutdownRequested_;
};

}  // namespace elysia::live2d
