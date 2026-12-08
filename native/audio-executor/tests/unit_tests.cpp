#include "elysia/audio/audio_decoder.hpp"
#include "elysia/audio/bus_state.hpp"
#include "elysia/audio/cli_options.hpp"
#include "elysia/common/base64.hpp"
#include "elysia/common/json.hpp"
#include "elysia/common/json_rpc.hpp"
#include "elysia/common/path_guard.hpp"
#include "elysia/common/sha1.hpp"
#include "elysia/common/thread_safe_queue.hpp"
#include "elysia/common/timing_safe.hpp"

#include <array>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr double PI_DOUBLE = 3.14159265358979323846;
constexpr std::uint32_t TEST_WAV_SAMPLE_RATE = 48000;
constexpr std::size_t TEST_WAV_FRAMES = 4800;
constexpr std::uint64_t EXPECTED_WAV_DURATION_MS = 100;
constexpr double TEST_TONE_HZ = 440.0;
constexpr float TEST_TONE_AMPLITUDE = 0.5f;
constexpr float INT16_SCALE_FLOAT = 32767.0f;
constexpr std::size_t WAV_HEADER_BYTES = 44;
constexpr std::size_t WAV_RIFF_PREFIX_BYTES = 8;
constexpr std::uint32_t WAV_FMT_CHUNK_BYTES = 16;
constexpr std::uint16_t WAV_PCM_FORMAT = 1;
constexpr std::uint16_t WAV_MONO_CHANNELS = 1;
constexpr std::uint16_t WAV_PCM16_FRAME_BYTES = 2;
constexpr std::uint16_t WAV_BITS_PER_SAMPLE = 16;
constexpr std::size_t TEST_MIX_BLOCK_FRAMES = 960;
constexpr float EXPECTED_SINE_RMS_MIN = 0.30f;
constexpr float EXPECTED_SINE_RMS_MAX = 0.40f;
constexpr std::int64_t EXPECTED_JSON_ID = 42;
constexpr std::uint32_t BYTE_MASK = 0xFFU;
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;
constexpr std::size_t TEST_QUEUE_CAPACITY = 2;
constexpr int TEST_QUEUE_ITEM_FIRST = 10;
constexpr int TEST_QUEUE_ITEM_SECOND = 20;
constexpr int TEST_QUEUE_ITEM_THIRD = 30;
constexpr int TEST_QUEUE_ITEM_ASYNC = 40;

int g_failureCount = 0;

void assertCondition(bool isPassed, const char* label) {
  if (!isPassed) {
    std::cerr << "[FAIL] " << label << "\n";
    ++g_failureCount;
  }
}

void appendUint16Le(std::vector<std::uint8_t>& out, std::uint16_t value) {
  out.push_back(static_cast<std::uint8_t>(value & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_8) & BYTE_MASK));
}

void appendUint32Le(std::vector<std::uint8_t>& out, std::uint32_t value) {
  out.push_back(static_cast<std::uint8_t>(value & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_8) & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_16) & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_24) & BYTE_MASK));
}

std::vector<std::uint8_t> synthesizeMonoSineWav(std::size_t frameCount, float amplitude) {
  const auto dataBytes = static_cast<std::uint32_t>(frameCount * sizeof(std::int16_t));
  std::vector<std::uint8_t> wav;
  wav.reserve(WAV_HEADER_BYTES + dataBytes);

  wav.insert(wav.end(), {'R', 'I', 'F', 'F'});
  appendUint32Le(wav, static_cast<std::uint32_t>(WAV_HEADER_BYTES - WAV_RIFF_PREFIX_BYTES + dataBytes));
  wav.insert(wav.end(), {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
  appendUint32Le(wav, WAV_FMT_CHUNK_BYTES);
  appendUint16Le(wav, WAV_PCM_FORMAT);
  appendUint16Le(wav, WAV_MONO_CHANNELS);
  appendUint32Le(wav, TEST_WAV_SAMPLE_RATE);
  appendUint32Le(wav, TEST_WAV_SAMPLE_RATE * WAV_PCM16_FRAME_BYTES);
  appendUint16Le(wav, WAV_PCM16_FRAME_BYTES);
  appendUint16Le(wav, WAV_BITS_PER_SAMPLE);
  wav.insert(wav.end(), {'d', 'a', 't', 'a'});
  appendUint32Le(wav, dataBytes);

  for (std::size_t idx = 0; idx < frameCount; ++idx) {
    const double phase = (2.0 * PI_DOUBLE * TEST_TONE_HZ * static_cast<double>(idx)) /
                         static_cast<double>(TEST_WAV_SAMPLE_RATE);
    const auto sample =
        static_cast<std::int16_t>(std::lrint(std::sin(phase) * amplitude * INT16_SCALE_FLOAT));
    appendUint16Le(wav, static_cast<std::uint16_t>(sample));
  }
  return wav;
}

void testSha1Base64AndAuth() {
  // RFC 6455 section 1.3 normative handshake vector.
  const std::string seed = "dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const auto digest = elysia::common::computeSha1(seed);
  const std::string accept = elysia::common::encodeBase64(digest);
  assertCondition(accept == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455 Sec-WebSocket-Accept vector");

  const auto roundTrip = elysia::common::decodeBase64(accept);
  assertCondition(roundTrip.has_value() && roundTrip->size() == elysia::common::SHA1_DIGEST_BYTES,
                  "Base64 decode round-trip length");
  assertCondition(!elysia::common::decodeBase64("not!valid").has_value(),
                  "Base64 rejects invalid characters");

  assertCondition(elysia::common::hasValidBearerToken("Bearer secret-token-123", "secret-token-123"),
                  "Bearer valid token matches");
  assertCondition(elysia::common::hasValidBearerToken("bearer secret-token-123", "secret-token-123"),
                  "Bearer case-insensitive scheme matches");
  assertCondition(!elysia::common::hasValidBearerToken("Bearer wrong-token", "secret-token-123"),
                  "Bearer wrong token rejected");
  assertCondition(!elysia::common::hasValidBearerToken("Bearer ", ""),
                  "Empty expected token fails closed");
}

void testJsonAndRpc() {
  const auto parsed = elysia::common::parseJson(
      R"({"jsonrpc":"2.0","id":42,"method":"player.volume","params":{"channel":"tts","volume":35}})");
  assertCondition(parsed.hasValue() && parsed.value->isObject(), "JSON object parse");
  assertCondition(parsed.value->findField("id")->asInt64() == EXPECTED_JSON_ID,
                  "JSON int64 extraction");

  const auto rpcOutcome = elysia::common::parseJsonRpcRequest(
      R"({"jsonrpc":"2.0","id":"req-1","method":"system.ping"})");
  assertCondition(rpcOutcome.hasRequest() && rpcOutcome.request->method == "system.ping",
                  "JSON-RPC 2.0 request parsing");

  const auto badRpc = elysia::common::parseJsonRpcRequest(R"({"jsonrpc":"1.0","id":1,"method":"x"})");
  assertCondition(!badRpc.hasRequest() && badRpc.errorResponseJson.has_value(),
                  "JSON-RPC 1.0 rejected");
}

void testPathGuardTraversalAndPrefixSpoofing() {
  const auto tempBase = std::filesystem::temp_directory_path() / "elysia_path_guard_test";
  const auto allowedDir = tempBase / "music";
  const auto siblingDir = tempBase / "music-evil";
  std::error_code ec;
  std::filesystem::remove_all(tempBase, ec);
  std::filesystem::create_directories(allowedDir, ec);
  std::filesystem::create_directories(siblingDir, ec);

  const auto safeFile = allowedDir / "clip.wav";
  const auto evilFile = siblingDir / "secret.wav";
  {
    std::ofstream outSafe(safeFile, std::ios::binary);
    outSafe << "RIFF";
    std::ofstream outEvil(evilFile, std::ios::binary);
    outEvil << "RIFF";
  }

  const auto toFileUrl = [](const std::filesystem::path& filePath) {
    std::string generic = filePath.generic_string();
    if (!generic.empty() && generic.front() != '/') {
      generic.insert(generic.begin(), '/');
    }
    return "file://" + generic;
  };

  const std::vector<std::filesystem::path> roots{allowedDir};
  const auto allowedRes = elysia::common::resolveControlledFileUrl(toFileUrl(safeFile), roots);
  assertCondition(allowedRes.hasResolvedPath(), "Controlled file:// inside root allowed");

  const auto spoofRes = elysia::common::resolveControlledFileUrl(toFileUrl(evilFile), roots);
  assertCondition(!spoofRes.hasResolvedPath(), "Prefix-spoof sibling directory rejected");

  const std::string traversalUrl = toFileUrl(allowedDir) + "/../music-evil/secret.wav";
  assertCondition(!elysia::common::resolveControlledFileUrl(traversalUrl, roots).hasResolvedPath(),
                  "Raw '..' traversal rejected");

  const std::string encodedTraversalUrl = toFileUrl(allowedDir) + "/%2e%2e/music-evil/secret.wav";
  assertCondition(
      !elysia::common::resolveControlledFileUrl(encodedTraversalUrl, roots).hasResolvedPath(),
      "Percent-encoded '..' traversal rejected");

  assertCondition(!elysia::common::resolveControlledFileUrl(toFileUrl(safeFile), {}).hasResolvedPath(),
                  "Empty whitelist fails closed");

  std::filesystem::remove_all(tempBase, ec);
}

void testWavDecodeAndDualBusIsolation() {
  const auto wavBytes = synthesizeMonoSineWav(TEST_WAV_FRAMES, TEST_TONE_AMPLITUDE);
  const auto decoded = elysia::audio::decodeWavBytes(wavBytes);
  assertCondition(decoded.hasAudio(), "Synthetic mono 16-bit WAV decodes cleanly");
  assertCondition(decoded.audio->getFrameCount() == TEST_WAV_FRAMES, "WAV frame count preserved");
  assertCondition(decoded.audio->durationMs == EXPECTED_WAV_DURATION_MS,
                  "WAV duration computed accurately");

  elysia::audio::AudioBus musicBus(elysia::audio::AudioBusId::Music);
  elysia::audio::AudioBus voiceBus(elysia::audio::AudioBusId::Voice);
  musicBus.startTrack(*decoded.audio, "BGM", "inline://bgm", 0);
  voiceBus.startTrack(*decoded.audio, "TTS", "inline://tts", 0);
  voiceBus.pauseTrack();

  std::vector<float> mixBuffer(TEST_MIX_BLOCK_FRAMES * elysia::audio::MIX_CHANNEL_COUNT, 0.0f);
  musicBus.mixIntoBuffer(mixBuffer.data(), TEST_MIX_BLOCK_FRAMES);
  voiceBus.mixIntoBuffer(mixBuffer.data(), TEST_MIX_BLOCK_FRAMES);

  assertCondition(musicBus.getLatestLevel().rms > EXPECTED_SINE_RMS_MIN &&
                      musicBus.getLatestLevel().rms < EXPECTED_SINE_RMS_MAX,
                  "Music bus RMS reflects active sine amplitude");
  assertCondition(voiceBus.getLatestLevel().rms == 0.0f && voiceBus.getLatestLevel().peak == 0.0f,
                  "Paused voice bus stays silent while music plays");

  const auto stopNotice = voiceBus.stopTrack();
  assertCondition(stopNotice.has_value() && stopNotice->reason == "stopped",
                  "Stopping voice bus emits stopped notice");
  assertCondition(musicBus.getStatusSnapshot().isPlaying,
                  "Stopping voice bus does not disturb music bus");
}

void testThreadSafeQueue() {
  elysia::common::ThreadSafeQueue<int> queue(TEST_QUEUE_CAPACITY);
  assertCondition(!queue.isClosed(), "New queue starts open");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_FIRST) == elysia::common::QueuePushStatus::Enqueued,
                  "Queue accepts first bounded item");
  assertCondition(
      queue.enqueue(TEST_QUEUE_ITEM_SECOND) == elysia::common::QueuePushStatus::Enqueued,
      "Queue accepts second bounded item");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_THIRD) == elysia::common::QueuePushStatus::Full,
                  "Queue reports Full at capacity");

  queue.enqueueDropOldest(TEST_QUEUE_ITEM_THIRD);
  assertCondition(queue.tryDequeue() == TEST_QUEUE_ITEM_SECOND,
                  "enqueueDropOldest evicts oldest element");
  assertCondition(queue.tryDequeue() == TEST_QUEUE_ITEM_THIRD,
                  "enqueueDropOldest preserves newest element");
  assertCondition(!queue.tryDequeue().has_value(), "Empty queue tryDequeue returns nullopt");

  std::optional<int> asyncItem;
  std::thread consumer([&queue, &asyncItem]() { asyncItem = queue.waitDequeue(); });
  assertCondition(
      queue.enqueue(TEST_QUEUE_ITEM_ASYNC) == elysia::common::QueuePushStatus::Enqueued,
      "Producer wakes blocked waitDequeue consumer");
  consumer.join();
  assertCondition(asyncItem == TEST_QUEUE_ITEM_ASYNC, "Blocked consumer receives produced item");

  std::optional<int> closedItem = TEST_QUEUE_ITEM_FIRST;
  std::thread closingConsumer([&queue, &closedItem]() { closedItem = queue.waitDequeue(); });
  queue.close();
  closingConsumer.join();
  assertCondition(queue.isClosed() && !closedItem.has_value(),
                  "close() wakes blocked consumer with nullopt");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_FIRST) == elysia::common::QueuePushStatus::Closed,
                  "Closed queue rejects subsequent enqueue");
}

void testCliOptionParsing() {
  constexpr std::array<const char*, 6> VALID_ARGS{
      "elysia-audio-executor", "--port", "19277", "--token", "tok123", "--null-audio"};
  const auto parsed =
      elysia::audio::parseCliOptions(static_cast<int>(VALID_ARGS.size()), VALID_ARGS.data());
  assertCondition(parsed.hasOptions() &&
                      parsed.options->port == elysia::audio::DEFAULT_AUDIO_EXECUTOR_PORT &&
                      parsed.options->isNullAudio,
                  "CLI valid options parsed");

  constexpr std::array<const char*, 5> BAD_PORT_ARGS{
      "elysia-audio-executor", "--port", "99999", "--token", "tok123"};
  assertCondition(!elysia::audio::parseCliOptions(static_cast<int>(BAD_PORT_ARGS.size()),
                                                  BAD_PORT_ARGS.data())
                       .hasOptions(),
                  "CLI out-of-range port rejected");
}

}  // namespace

int main() {
  testSha1Base64AndAuth();
  testJsonAndRpc();
  testPathGuardTraversalAndPrefixSpoofing();
  testWavDecodeAndDualBusIsolation();
  testThreadSafeQueue();
  testCliOptionParsing();

  if (g_failureCount > 0) {
    std::cerr << "[elysia-audio-unit-tests] FAILED with " << g_failureCount << " error(s).\n";
    return 1;
  }
  std::cout << "[elysia-audio-unit-tests] ALL PASSED.\n";
  return 0;
}
