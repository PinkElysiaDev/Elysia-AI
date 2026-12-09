#ifdef _WIN32

#include "elysia/live2d/render_backend.hpp"

#include <windows.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dxgi1_2.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <future>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace elysia::live2d {

namespace {

constexpr wchar_t OVERLAY_WINDOW_CLASS_NAME[] = L"ElysiaLive2dD3d11WindowClass";
constexpr wchar_t OVERLAY_WINDOW_TITLE[] = L"Elysia Live2D";
constexpr UINT SWAPCHAIN_BUFFER_COUNT = 2;
constexpr int FPS_MEASURE_WINDOW_MS = 500;
constexpr int FALLBACK_FRAME_SLEEP_MS = 16;
constexpr std::size_t HEX_COLOR_LENGTH = 7;
constexpr double MAX_COLOR_CHANNEL = 255.0;

template <typename T>
class ComPtr {
 public:
  ComPtr() noexcept = default;
  ~ComPtr() { reset(); }

  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;

  ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }

  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }

  T* get() const noexcept { return ptr_; }
  T* operator->() const noexcept { return ptr_; }
  explicit operator bool() const noexcept { return ptr_ != nullptr; }

  T** put() noexcept {
    reset();
    return &ptr_;
  }

  void** putVoid() noexcept {
    reset();
    return reinterpret_cast<void**>(&ptr_);
  }

  void reset() noexcept {
    if (ptr_ != nullptr) {
      ptr_->Release();
      ptr_ = nullptr;
    }
  }

 private:
  T* ptr_ = nullptr;
};

std::string formatHresultHex(HRESULT hr) {
  std::ostringstream oss;
  oss << "0x" << std::hex << std::uppercase << static_cast<std::uint32_t>(hr);
  return oss.str();
}

int parseHexByte(std::string_view hexPair) noexcept {
  auto hexVal = [](char ch) -> int {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + (ch - 'a');
    if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
    return 0;
  };
  return (hexVal(hexPair[0]) << 4) | hexVal(hexPair[1]);
}

std::array<float, 4> computePremultipliedClearColor(const StageState& stage) noexcept {
  if (stage.bgMode == "color" && stage.bgColor.size() == HEX_COLOR_LENGTH &&
      stage.bgColor.front() == '#') {
    const float alpha = static_cast<float>(std::clamp(stage.bgAlpha, 0.0, 1.0));
    const float red =
        static_cast<float>(parseHexByte(std::string_view(stage.bgColor).substr(1, 2)) /
                           MAX_COLOR_CHANNEL);
    const float green =
        static_cast<float>(parseHexByte(std::string_view(stage.bgColor).substr(3, 2)) /
                           MAX_COLOR_CHANNEL);
    const float blue =
        static_cast<float>(parseHexByte(std::string_view(stage.bgColor).substr(5, 2)) /
                           MAX_COLOR_CHANNEL);
    return {red * alpha, green * alpha, blue * alpha, alpha};
  }
  return {0.0f, 0.0f, 0.0f, 0.0f};
}

class Win32D3d11RenderBackend final : public IRenderBackend {
 public:
  Win32D3d11RenderBackend() = default;
  ~Win32D3d11RenderBackend() override { stop(); }

  std::string getBackendName() const override {
#ifdef ELYSIA_HAS_CUBISM_SDK
    return "d3d11-cubism";
#else
    return "d3d11-win32";
#endif
  }

  std::vector<std::string> getCapabilities() const override {
    std::vector<std::string> caps{
        "transparent",
        "always-on-top",
        "click-through",
        "position",
        "lip-sync",
        "stage",
        "subtitle",
    };
#ifdef ELYSIA_HAS_CUBISM_SDK
    caps.emplace_back("cubism-sdk");
#endif
    return caps;
  }

  void setCallbacks(RenderBackendCallbacks callbacks) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    callbacks_ = std::move(callbacks);
  }

  std::string start() override {
    if (isRunning_.load(std::memory_order_acquire)) {
      return {};
    }
    stopRequested_.store(false, std::memory_order_release);

    std::promise<std::string> readyPromise;
    auto readyFuture = readyPromise.get_future();
    renderThread_ = std::thread(&Win32D3d11RenderBackend::runRenderThread, this,
                                std::move(readyPromise));

    const std::string startupError = readyFuture.get();
    if (!startupError.empty()) {
      stopRequested_.store(true, std::memory_order_release);
      if (renderThread_.joinable()) {
        renderThread_.join();
      }
      isRunning_.store(false, std::memory_order_release);
      return startupError;
    }

    isRunning_.store(true, std::memory_order_release);
    return {};
  }

  void stop() override {
    stopRequested_.store(true, std::memory_order_release);
    const HWND activeHwnd = hwnd_.load(std::memory_order_acquire);
    if (activeHwnd != nullptr) {
      PostMessageW(activeHwnd, WM_CLOSE, 0, 0);
    }
    if (renderThread_.joinable()) {
      renderThread_.join();
    }
    isRunning_.store(false, std::memory_order_release);
    measuredFps_.store(0.0, std::memory_order_release);
  }

  std::string loadModel(const ValidatedModelPackage& package) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    activeModel_ = package;
    isModelDirty_ = true;
    return {};
  }

  void applyExpression(std::optional<std::string_view> expressionName) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    activeExpression_ = expressionName.has_value() ? std::optional<std::string>(*expressionName)
                                                   : std::nullopt;
  }

  void triggerMotion(std::string_view motionName) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    activeMotion_ = std::string(motionName);
  }

  void setMouthOpenY(float mouthOpenY) noexcept override {
    const float clamped = std::clamp(mouthOpenY, 0.0f, 1.0f);
    mouthOpenY_.store(clamped, std::memory_order_release);
    lipSyncUpdateCount_.fetch_add(1, std::memory_order_relaxed);
  }

  void applyTransform(const TransformState& transform) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    transform_ = transform;
  }

  void applyStage(const StageState& stage) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    stage_ = stage;
  }

  void applyWindow(const WindowState& window) override {
    isClickThrough_.store(window.isClickThrough, std::memory_order_release);
    isLocked_.store(window.isLocked, std::memory_order_release);
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      window_ = window;
      isWindowDirty_ = true;
    }
    const HWND activeHwnd = hwnd_.load(std::memory_order_acquire);
    if (activeHwnd != nullptr) {
      PostMessageW(activeHwnd, WM_NULL, 0, 0);
    }
  }

  void showDisplay(const DisplayOverlayState& display) override {
    std::lock_guard<std::mutex> lock(stateMutex_);
    display_ = display;
  }

  double getCurrentFps() const noexcept override {
    return measuredFps_.load(std::memory_order_acquire);
  }

  float getCurrentMouthOpenY() const noexcept override {
    return mouthOpenY_.load(std::memory_order_acquire);
  }

  std::uint64_t getLipSyncUpdateCount() const noexcept override {
    return lipSyncUpdateCount_.load(std::memory_order_acquire);
  }

 private:
  struct GraphicsResources {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> deviceContext;
    ComPtr<IDXGISwapChain1> swapChain;
    ComPtr<ID3D11RenderTargetView> renderTargetView;
    ComPtr<IDCompositionDevice> dcompDevice;
    ComPtr<IDCompositionTarget> dcompTarget;
    ComPtr<IDCompositionVisual> dcompVisual;
    UINT swapWidth = static_cast<UINT>(DEFAULT_WINDOW_WIDTH);
    UINT swapHeight = static_cast<UINT>(DEFAULT_WINDOW_HEIGHT);
  };

  static LRESULT CALLBACK staticWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_NCCREATE) {
      const auto* createStruct = reinterpret_cast<const CREATESTRUCTW*>(lParam);
      if (createStruct != nullptr && createStruct->lpCreateParams != nullptr) {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                          reinterpret_cast<LONG_PTR>(createStruct->lpCreateParams));
      }
    }
    auto* self = reinterpret_cast<Win32D3d11RenderBackend*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (self != nullptr) {
      return self->handleWindowMessage(hwnd, msg, wParam, lParam);
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
  }

  LRESULT handleWindowMessage(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
      case WM_NCHITTEST: {
        if (isClickThrough_.load(std::memory_order_acquire)) {
          return HTTRANSPARENT;
        }
        return isLocked_.load(std::memory_order_acquire) ? HTCLIENT : HTCAPTION;
      }
      case WM_EXITSIZEMOVE: {
        RECT rect{};
        if (GetWindowRect(hwnd, &rect) != FALSE) {
          const int posX = static_cast<int>(rect.left);
          const int posY = static_cast<int>(rect.top);
          const int width = std::max(MIN_WINDOW_SIZE, static_cast<int>(rect.right - rect.left));
          const int height = std::max(MIN_WINDOW_SIZE, static_cast<int>(rect.bottom - rect.top));
          std::function<void(int, int, int, int)> movedCallback;
          {
            std::lock_guard<std::mutex> lock(stateMutex_);
            window_.posX = posX;
            window_.posY = posY;
            window_.width = width;
            window_.height = height;
            movedCallback = callbacks_.onWindowMoved;
          }
          if (movedCallback) {
            movedCallback(posX, posY, width, height);
          }
        }
        return 0;
      }
      case WM_CLOSE: {
        stopRequested_.store(true, std::memory_order_release);
        DestroyWindow(hwnd);
        return 0;
      }
      case WM_DESTROY: {
        PostQuitMessage(0);
        return 0;
      }
      default:
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
  }

  std::string registerAndCreateWindow(HINSTANCE instance, HWND& hwndOut) {
    WNDCLASSEXW windowClass{};
    windowClass.cbSize = sizeof(WNDCLASSEXW);
    windowClass.style = CS_HREDRAW | CS_VREDRAW;
    windowClass.lpfnWndProc = &Win32D3d11RenderBackend::staticWndProc;
    windowClass.hInstance = instance;
    windowClass.lpszClassName = OVERLAY_WINDOW_CLASS_NAME;

    if (RegisterClassExW(&windowClass) == 0) {
      const DWORD err = GetLastError();
      if (err != ERROR_CLASS_ALREADY_EXISTS) {
        return "RegisterClassExW failed with Win32 error " + std::to_string(err);
      }
    }

    WindowState initialWindow;
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      initialWindow = window_;
    }
    isClickThrough_.store(initialWindow.isClickThrough, std::memory_order_release);
    isLocked_.store(initialWindow.isLocked, std::memory_order_release);

    DWORD exStyle = WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOOLWINDOW;
    if (initialWindow.isAlwaysOnTop) exStyle |= WS_EX_TOPMOST;
    if (initialWindow.isClickThrough) exStyle |= WS_EX_TRANSPARENT;

    hwndOut = CreateWindowExW(exStyle, OVERLAY_WINDOW_CLASS_NAME, OVERLAY_WINDOW_TITLE, WS_POPUP,
                              initialWindow.posX, initialWindow.posY, initialWindow.width,
                              initialWindow.height, nullptr, nullptr, instance, this);
    if (hwndOut == nullptr) {
      return "CreateWindowExW failed with Win32 error " + std::to_string(GetLastError());
    }
    return {};
  }

  std::string createRenderTargetView(GraphicsResources& gfx) {
    ComPtr<ID3D11Texture2D> backBuffer;
    const HRESULT bufHr =
        gfx.swapChain->GetBuffer(0, __uuidof(ID3D11Texture2D), backBuffer.putVoid());
    if (FAILED(bufHr)) {
      return "IDXGISwapChain1::GetBuffer failed (" + formatHresultHex(bufHr) + ")";
    }
    const HRESULT rtvHr =
        gfx.device->CreateRenderTargetView(backBuffer.get(), nullptr, gfx.renderTargetView.put());
    if (FAILED(rtvHr)) {
      return "ID3D11Device::CreateRenderTargetView failed (" + formatHresultHex(rtvHr) + ")";
    }
    return {};
  }

  std::string initializeGraphics(HWND hwnd, GraphicsResources& gfx) {
    const UINT createFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    constexpr std::array<D3D_FEATURE_LEVEL, 2> FEATURE_LEVELS{
        D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0,
    };

    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, createFlags,
                                   FEATURE_LEVELS.data(), static_cast<UINT>(FEATURE_LEVELS.size()),
                                   D3D11_SDK_VERSION, gfx.device.put(), nullptr,
                                   gfx.deviceContext.put());
    if (FAILED(hr)) {
      hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, createFlags,
                             FEATURE_LEVELS.data(), static_cast<UINT>(FEATURE_LEVELS.size()),
                             D3D11_SDK_VERSION, gfx.device.put(), nullptr, gfx.deviceContext.put());
    }
    if (FAILED(hr)) {
      return "D3D11CreateDevice failed (" + formatHresultHex(hr) + ")";
    }

    ComPtr<IDXGIDevice> dxgiDevice;
    hr = gfx.device->QueryInterface(__uuidof(IDXGIDevice), dxgiDevice.putVoid());
    if (FAILED(hr)) {
      return "QueryInterface(IDXGIDevice) failed (" + formatHresultHex(hr) + ")";
    }

    ComPtr<IDXGIAdapter> dxgiAdapter;
    hr = dxgiDevice->GetAdapter(dxgiAdapter.put());
    if (FAILED(hr)) {
      return "IDXGIDevice::GetAdapter failed (" + formatHresultHex(hr) + ")";
    }

    ComPtr<IDXGIFactory2> dxgiFactory;
    hr = dxgiAdapter->GetParent(__uuidof(IDXGIFactory2), dxgiFactory.putVoid());
    if (FAILED(hr)) {
      return "IDXGIAdapter::GetParent(IDXGIFactory2) failed (" + formatHresultHex(hr) + ")";
    }

    WindowState currentWindow;
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      currentWindow = window_;
    }
    gfx.swapWidth = static_cast<UINT>(std::max(MIN_WINDOW_SIZE, currentWindow.width));
    gfx.swapHeight = static_cast<UINT>(std::max(MIN_WINDOW_SIZE, currentWindow.height));

    DXGI_SWAP_CHAIN_DESC1 swapDesc{};
    swapDesc.Width = gfx.swapWidth;
    swapDesc.Height = gfx.swapHeight;
    swapDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    swapDesc.SampleDesc.Count = 1;
    swapDesc.SampleDesc.Quality = 0;
    swapDesc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    swapDesc.BufferCount = SWAPCHAIN_BUFFER_COUNT;
    swapDesc.Scaling = DXGI_SCALING_STRETCH;
    swapDesc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
    swapDesc.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;

    hr = dxgiFactory->CreateSwapChainForComposition(dxgiDevice.get(), &swapDesc, nullptr,
                                                    gfx.swapChain.put());
    if (FAILED(hr)) {
      return "CreateSwapChainForComposition failed (" + formatHresultHex(hr) + ")";
    }

    hr = DCompositionCreateDevice(dxgiDevice.get(), __uuidof(IDCompositionDevice),
                                  gfx.dcompDevice.putVoid());
    if (FAILED(hr)) {
      return "DCompositionCreateDevice failed (" + formatHresultHex(hr) + ")";
    }
    hr = gfx.dcompDevice->CreateTargetForHwnd(hwnd, TRUE, gfx.dcompTarget.put());
    if (FAILED(hr)) {
      return "IDCompositionDevice::CreateTargetForHwnd failed (" + formatHresultHex(hr) + ")";
    }
    hr = gfx.dcompDevice->CreateVisual(gfx.dcompVisual.put());
    if (FAILED(hr)) {
      return "IDCompositionDevice::CreateVisual failed (" + formatHresultHex(hr) + ")";
    }
    hr = gfx.dcompVisual->SetContent(gfx.swapChain.get());
    if (FAILED(hr)) {
      return "IDCompositionVisual::SetContent failed (" + formatHresultHex(hr) + ")";
    }
    hr = gfx.dcompTarget->SetRoot(gfx.dcompVisual.get());
    if (FAILED(hr)) {
      return "IDCompositionTarget::SetRoot failed (" + formatHresultHex(hr) + ")";
    }
    hr = gfx.dcompDevice->Commit();
    if (FAILED(hr)) {
      return "IDCompositionDevice::Commit failed (" + formatHresultHex(hr) + ")";
    }
    return createRenderTargetView(gfx);
  }

  void syncDirtyWindowState(HWND hwnd, GraphicsResources& gfx) {
    WindowState desired;
    bool shouldApply = false;
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      if (isWindowDirty_) {
        desired = window_;
        isWindowDirty_ = false;
        shouldApply = true;
      }
    }
    if (!shouldApply) return;

    LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if (desired.isClickThrough) {
      exStyle |= WS_EX_TRANSPARENT;
    } else {
      exStyle &= ~static_cast<LONG_PTR>(WS_EX_TRANSPARENT);
    }
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, exStyle);

    const HWND zOrder = desired.isAlwaysOnTop ? HWND_TOPMOST : HWND_NOTOPMOST;
    SetWindowPos(hwnd, zOrder, desired.posX, desired.posY, desired.width, desired.height,
                 SWP_NOACTIVATE | SWP_FRAMECHANGED);

    const UINT nextWidth = static_cast<UINT>(std::max(MIN_WINDOW_SIZE, desired.width));
    const UINT nextHeight = static_cast<UINT>(std::max(MIN_WINDOW_SIZE, desired.height));
    if (nextWidth != gfx.swapWidth || nextHeight != gfx.swapHeight) {
      gfx.deviceContext->OMSetRenderTargets(0, nullptr, nullptr);
      gfx.renderTargetView.reset();
      const HRESULT resizeHr = gfx.swapChain->ResizeBuffers(
          SWAPCHAIN_BUFFER_COUNT, nextWidth, nextHeight, DXGI_FORMAT_B8G8R8A8_UNORM, 0);
      if (SUCCEEDED(resizeHr)) {
        gfx.swapWidth = nextWidth;
        gfx.swapHeight = nextHeight;
        const std::string rtvErr = createRenderTargetView(gfx);
        if (!rtvErr.empty()) {
          emitError("D3D11_RESIZE_FAILED", rtvErr, false);
        }
        if (gfx.dcompDevice) {
          gfx.dcompDevice->Commit();
        }
      } else {
        emitError("D3D11_RESIZE_FAILED",
                  "IDXGISwapChain1::ResizeBuffers failed (" + formatHresultHex(resizeHr) + ")",
                  false);
      }
    }
  }

#ifdef ELYSIA_HAS_CUBISM_SDK
  void renderCubismSdkFrame(GraphicsResources& gfx,
                            const ValidatedModelPackage& model,
                            const StageState& stage,
                            const TransformState& transform,
                            float mouthOpenY,
                            double deltaSec) {
    // Real Live2D Cubism Native SDK D3D11 rendering hook when compiled with -DCUBISM_SDK_PATH.
    (void)gfx;
    (void)model;
    (void)stage;
    (void)transform;
    (void)mouthOpenY;
    (void)deltaSec;
  }
#endif

  void renderSingleFrame(GraphicsResources& gfx, double deltaSec) {
    if (!gfx.renderTargetView) return;

    StageState currentStage;
    TransformState currentTransform;
    std::optional<ValidatedModelPackage> currentModel;
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      currentStage = stage_;
      currentTransform = transform_;
      currentModel = activeModel_;
      isModelDirty_ = false;
    }

    ID3D11RenderTargetView* rtv = gfx.renderTargetView.get();
    gfx.deviceContext->OMSetRenderTargets(1, &rtv, nullptr);

    D3D11_VIEWPORT viewport{};
    viewport.TopLeftX = 0.0f;
    viewport.TopLeftY = 0.0f;
    viewport.Width = static_cast<FLOAT>(gfx.swapWidth);
    viewport.Height = static_cast<FLOAT>(gfx.swapHeight);
    viewport.MinDepth = 0.0f;
    viewport.MaxDepth = 1.0f;
    gfx.deviceContext->RSSetViewports(1, &viewport);

    const auto clearColor = computePremultipliedClearColor(currentStage);
    gfx.deviceContext->ClearRenderTargetView(rtv, clearColor.data());

#ifdef ELYSIA_HAS_CUBISM_SDK
    if (currentModel.has_value()) {
      renderCubismSdkFrame(gfx, *currentModel, currentStage, currentTransform,
                           mouthOpenY_.load(std::memory_order_acquire), deltaSec);
    }
#else
    (void)currentTransform;
    (void)currentModel;
    (void)deltaSec;
#endif

    const HRESULT presentHr = gfx.swapChain->Present(1, 0);
    if (presentHr == DXGI_ERROR_DEVICE_REMOVED || presentHr == DXGI_ERROR_DEVICE_RESET) {
      emitError("D3D11_DEVICE_LOST",
                "D3D11 swap chain device lost (" + formatHresultHex(presentHr) + ")", false);
    }
  }

  void emitError(std::string_view code, std::string_view message, bool isFatal) {
    std::function<void(std::string_view, std::string_view, bool)> errorCallback;
    {
      std::lock_guard<std::mutex> lock(stateMutex_);
      errorCallback = callbacks_.onError;
    }
    if (errorCallback) {
      errorCallback(code, message, isFatal);
    }
  }

  void runRenderThread(std::promise<std::string> readyPromise) {
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    HWND hwnd = nullptr;
    const std::string windowErr = registerAndCreateWindow(instance, hwnd);
    if (!windowErr.empty()) {
      emitError("WIN32_WINDOW_INIT_FAILED", windowErr, true);
      readyPromise.set_value(windowErr);
      return;
    }

    GraphicsResources gfx;
    const std::string gfxErr = initializeGraphics(hwnd, gfx);
    if (!gfxErr.empty()) {
      DestroyWindow(hwnd);
      emitError("D3D11_INIT_FAILED", gfxErr, true);
      readyPromise.set_value(gfxErr);
      return;
    }

    hwnd_.store(hwnd, std::memory_order_release);
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    readyPromise.set_value({});

    auto lastFrameTime = std::chrono::steady_clock::now();
    auto fpsWindowStart = lastFrameTime;
    std::uint64_t framesInWindow = 0;

    while (!stopRequested_.load(std::memory_order_acquire)) {
      MSG msg{};
      while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE) != FALSE) {
        if (msg.message == WM_QUIT) {
          stopRequested_.store(true, std::memory_order_release);
          break;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
      if (stopRequested_.load(std::memory_order_acquire)) break;

      syncDirtyWindowState(hwnd, gfx);

      const auto frameStart = std::chrono::steady_clock::now();
      const double deltaSec = std::chrono::duration<double>(frameStart - lastFrameTime).count();
      lastFrameTime = frameStart;

      renderSingleFrame(gfx, deltaSec);
      ++framesInWindow;

      const auto frameEnd = std::chrono::steady_clock::now();
      const auto elapsedWindowMs =
          std::chrono::duration_cast<std::chrono::milliseconds>(frameEnd - fpsWindowStart).count();
      if (elapsedWindowMs >= FPS_MEASURE_WINDOW_MS) {
        const double measured =
            static_cast<double>(framesInWindow) * 1000.0 / static_cast<double>(elapsedWindowMs);
        measuredFps_.store(measured, std::memory_order_release);
        framesInWindow = 0;
        fpsWindowStart = frameEnd;
      }

      const auto frameDurationMs =
          std::chrono::duration_cast<std::chrono::milliseconds>(frameEnd - frameStart).count();
      if (frameDurationMs < 2) {
        std::this_thread::sleep_for(std::chrono::milliseconds(FALLBACK_FRAME_SLEEP_MS));
      }
    }

    hwnd_.store(nullptr, std::memory_order_release);
    if (IsWindow(hwnd) != FALSE) {
      DestroyWindow(hwnd);
    }
    MSG drainMsg{};
    while (PeekMessageW(&drainMsg, nullptr, 0, 0, PM_REMOVE) != FALSE) {
      TranslateMessage(&drainMsg);
      DispatchMessageW(&drainMsg);
    }
    measuredFps_.store(0.0, std::memory_order_release);
  }

  std::thread renderThread_;
  std::atomic<HWND> hwnd_{nullptr};
  std::atomic<bool> isRunning_{false};
  std::atomic<bool> stopRequested_{false};
  std::atomic<bool> isClickThrough_{false};
  std::atomic<bool> isLocked_{false};
  std::atomic<float> mouthOpenY_{0.0f};
  std::atomic<std::uint64_t> lipSyncUpdateCount_{0};
  std::atomic<double> measuredFps_{0.0};

  mutable std::mutex stateMutex_;
  RenderBackendCallbacks callbacks_;
  std::optional<ValidatedModelPackage> activeModel_;
  bool isModelDirty_ = false;
  bool isWindowDirty_ = false;
  std::optional<std::string> activeExpression_;
  std::string activeMotion_;
  TransformState transform_;
  StageState stage_;
  WindowState window_;
  DisplayOverlayState display_;
};

}  // namespace

std::unique_ptr<IRenderBackend> createWin32D3d11RenderBackend() {
  return std::make_unique<Win32D3d11RenderBackend>();
}

}  // namespace elysia::live2d

#endif  // _WIN32
