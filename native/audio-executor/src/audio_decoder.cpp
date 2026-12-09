#include "elysia/audio/audio_decoder.hpp"

#ifdef ELYSIA_HAS_MINIAUDIO
#include <miniaudio.h>
#endif

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstring>
#include <fstream>
#include <system_error>

namespace elysia::audio {

namespace {

constexpr std::size_t RIFF_HEADER_BYTES = 12;
constexpr std::size_t CHUNK_HEADER_BYTES = 8;
constexpr std::size_t MIN_FMT_CHUNK_BYTES = 16;
constexpr std::uint16_t WAV_FORMAT_PCM = 1;
constexpr std::uint16_t WAV_FORMAT_IEEE_FLOAT = 3;

constexpr std::uint32_t MIN_SAMPLE_RATE_HZ = 8000;
constexpr std::uint32_t MAX_SAMPLE_RATE_HZ = 192000;
constexpr std::uint16_t MONO_CHANNELS = 1;
constexpr std::uint16_t STEREO_CHANNELS = 2;

constexpr std::uint16_t BITS_8 = 8;
constexpr std::uint16_t BITS_16 = 16;
constexpr std::uint16_t BITS_24 = 24;
constexpr std::uint16_t BITS_32 = 32;
constexpr std::size_t FOURCC_BYTES = 4;
constexpr std::size_t FMT_CHANNELS_OFFSET = 2;
constexpr std::size_t FMT_SAMPLE_RATE_OFFSET = 4;
constexpr std::size_t FMT_BITS_PER_SAMPLE_OFFSET = 14;
constexpr std::size_t BYTES_PER_PCM16_SAMPLE = 2;
constexpr std::size_t BYTES_PER_PCM32_SAMPLE = 4;

constexpr float PCM8_OFFSET = 128.0f;
constexpr float PCM8_SCALE = 128.0f;
constexpr float PCM16_SCALE = 32768.0f;
constexpr float PCM24_SCALE = 8388608.0f;
constexpr float PCM32_SCALE = 2147483648.0f;
constexpr std::int32_t INT24_SIGN_BIT = 0x00800000;
constexpr std::int32_t INT24_SIGN_EXTEND = static_cast<std::int32_t>(0xFF000000U);
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;
constexpr std::uint64_t MILLIS_PER_SECOND = 1000;
#ifdef ELYSIA_HAS_MINIAUDIO
constexpr ma_uint64 DECODE_CHUNK_FRAMES = 4096;
constexpr std::size_t MAX_INITIAL_RESERVE_FRAMES = static_cast<std::size_t>(MIX_SAMPLE_RATE_HZ) * 60;
#endif

std::string normalizeFormatHint(std::string_view rawHint) {
  while (!rawHint.empty() &&
         (rawHint.front() == ' ' || rawHint.front() == '\t' || rawHint.front() == '.')) {
    rawHint.remove_prefix(1);
  }
  while (!rawHint.empty() && (rawHint.back() == ' ' || rawHint.back() == '\t')) {
    rawHint.remove_suffix(1);
  }
  std::string normalized;
  normalized.reserve(rawHint.size());
  for (unsigned char ch : rawHint) {
    normalized.push_back(static_cast<char>(std::tolower(ch)));
  }
  return normalized;
}

#ifdef ELYSIA_HAS_MINIAUDIO
struct MiniaudioDecoderGuard {
  ma_decoder* decoder = nullptr;
  ~MiniaudioDecoderGuard() {
    if (decoder != nullptr) {
      ma_decoder_uninit(decoder);
    }
  }
};

std::optional<ma_encoding_format> resolveMiniaudioEncodingFormat(std::string_view normalizedHint) {
  if (normalizedHint.empty()) {
    return ma_encoding_format_unknown;
  }
  if (normalizedHint == "wav" || normalizedHint == "wave") {
    return ma_encoding_format_wav;
  }
  if (normalizedHint == "mp3" || normalizedHint == "mpeg") {
    return ma_encoding_format_mp3;
  }
  if (normalizedHint == "flac") {
    return ma_encoding_format_flac;
  }
  if (normalizedHint == "ogg" || normalizedHint == "oga" || normalizedHint == "vorbis") {
    return ma_encoding_format_vorbis;
  }
  return std::nullopt;
}

std::string formatDecoderInitError(std::string_view context, ma_result result) {
  const char* desc = ma_result_description(result);
  std::string msg(context);
  msg += " (ma_result=";
  msg += std::to_string(static_cast<int>(result));
  if (desc != nullptr && desc[0] != '\0') {
    msg += ": ";
    msg += desc;
  }
  msg += ")";
  return msg;
}

AudioDecodeResult drainMiniaudioDecoder(ma_decoder& decoder) {
  ma_uint64 estimatedFrames = 0;
  if (ma_decoder_get_length_in_pcm_frames(&decoder, &estimatedFrames) == MA_SUCCESS &&
      estimatedFrames > MAX_DECODED_TRACK_FRAMES) {
    return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
  }

  std::vector<float> outputSamples;
  if (estimatedFrames > 0) {
    const std::size_t reserveFrames =
        std::min<std::size_t>(static_cast<std::size_t>(estimatedFrames), MAX_INITIAL_RESERVE_FRAMES);
    outputSamples.reserve(reserveFrames * MIX_CHANNEL_COUNT);
  }

  std::vector<float> chunkBuffer(static_cast<std::size_t>(DECODE_CHUNK_FRAMES) * MIX_CHANNEL_COUNT);
  std::size_t totalFrames = 0;

  while (true) {
    ma_uint64 framesRead = 0;
    const ma_result readRes = ma_decoder_read_pcm_frames(
        &decoder, chunkBuffer.data(), DECODE_CHUNK_FRAMES, &framesRead);
    if (readRes != MA_SUCCESS && readRes != MA_AT_END) {
      return {std::nullopt, formatDecoderInitError("Failed while decoding audio frames", readRes)};
    }
    if (framesRead == 0) {
      break;
    }

    const auto chunkFrames = static_cast<std::size_t>(framesRead);
    if (chunkFrames > MAX_DECODED_TRACK_FRAMES ||
        totalFrames > MAX_DECODED_TRACK_FRAMES - chunkFrames) {
      return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
    }

    const std::size_t sampleCount = chunkFrames * MIX_CHANNEL_COUNT;
    const std::size_t baseOffset = outputSamples.size();
    outputSamples.resize(baseOffset + sampleCount);
    for (std::size_t idx = 0; idx < sampleCount; ++idx) {
      const float sample = chunkBuffer[idx];
      outputSamples[baseOffset + idx] =
          std::isfinite(sample) ? std::clamp(sample, -1.0f, 1.0f) : 0.0f;
    }

    totalFrames += chunkFrames;
    if (readRes == MA_AT_END) {
      break;
    }
  }

  if (totalFrames == 0) {
    return {std::nullopt, "Audio payload contains zero decodable frames"};
  }

  const std::uint64_t durationMs =
      (static_cast<std::uint64_t>(totalFrames) * MILLIS_PER_SECOND) / MIX_SAMPLE_RATE_HZ;
  return {DecodedAudioBuffer{std::move(outputSamples), MIX_SAMPLE_RATE_HZ, durationMs}, {}};
}
#endif

std::uint16_t readUint16Le(const std::uint8_t* ptr) noexcept {
  return static_cast<std::uint16_t>(ptr[0] | (static_cast<std::uint16_t>(ptr[1]) << SHIFT_8));
}

std::uint32_t readUint32Le(const std::uint8_t* ptr) noexcept {
  return static_cast<std::uint32_t>(ptr[0]) |
         (static_cast<std::uint32_t>(ptr[1]) << SHIFT_8) |
         (static_cast<std::uint32_t>(ptr[2]) << SHIFT_16) |
         (static_cast<std::uint32_t>(ptr[3]) << SHIFT_24);
}

bool hasFourCc(const std::uint8_t* ptr, const char tag[FOURCC_BYTES]) noexcept {
  return std::memcmp(ptr, tag, FOURCC_BYTES) == 0;
}

float decodeSampleToFloat(const std::uint8_t* samplePtr,
                          std::uint16_t audioFormat,
                          std::uint16_t bitsPerSample) noexcept {
  if (audioFormat == WAV_FORMAT_IEEE_FLOAT && bitsPerSample == BITS_32) {
    float rawFloat = 0.0f;
    std::memcpy(&rawFloat, samplePtr, sizeof(rawFloat));
    return std::isfinite(rawFloat) ? std::clamp(rawFloat, -1.0f, 1.0f) : 0.0f;
  }
  if (bitsPerSample == BITS_8) {
    return (static_cast<float>(samplePtr[0]) - PCM8_OFFSET) / PCM8_SCALE;
  }
  if (bitsPerSample == BITS_16) {
    const auto rawInt16 = static_cast<std::int16_t>(readUint16Le(samplePtr));
    return std::clamp(static_cast<float>(rawInt16) / PCM16_SCALE, -1.0f, 1.0f);
  }
  if (bitsPerSample == BITS_24) {
    std::int32_t rawInt24 = static_cast<std::int32_t>(samplePtr[0]) |
                            (static_cast<std::int32_t>(samplePtr[1]) << SHIFT_8) |
                            (static_cast<std::int32_t>(samplePtr[2]) << SHIFT_16);
    if ((rawInt24 & INT24_SIGN_BIT) != 0) {
      rawInt24 |= INT24_SIGN_EXTEND;
    }
    return std::clamp(static_cast<float>(rawInt24) / PCM24_SCALE, -1.0f, 1.0f);
  }
  const auto rawInt32 = static_cast<std::int32_t>(readUint32Le(samplePtr));
  return std::clamp(static_cast<float>(rawInt32) / PCM32_SCALE, -1.0f, 1.0f);
}

AudioDecodeResult resampleToCanonicalStereo(const std::vector<float>& sourceStereo,
                                            std::uint32_t sourceSampleRateHz) {
  const std::size_t sourceFrames = sourceStereo.size() / MIX_CHANNEL_COUNT;
  if (sourceFrames == 0) {
    return {std::nullopt, "Audio payload contains zero frames"};
  }

  std::vector<float> outputSamples;
  if (sourceSampleRateHz == MIX_SAMPLE_RATE_HZ) {
    if (sourceFrames > MAX_DECODED_TRACK_FRAMES) {
      return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
    }
    outputSamples = sourceStereo;
  } else {
    const double ratio =
        static_cast<double>(MIX_SAMPLE_RATE_HZ) / static_cast<double>(sourceSampleRateHz);
    const auto targetFrames = static_cast<std::size_t>(std::llround(sourceFrames * ratio));
    if (targetFrames == 0 || targetFrames > MAX_DECODED_TRACK_FRAMES) {
      return {std::nullopt, "Resampled audio frame count is out of permitted bounds"};
    }
    outputSamples.resize(targetFrames * MIX_CHANNEL_COUNT);
    const double step = static_cast<double>(sourceSampleRateHz) /
                        static_cast<double>(MIX_SAMPLE_RATE_HZ);
    for (std::size_t frameIdx = 0; frameIdx < targetFrames; ++frameIdx) {
      const double srcPos = static_cast<double>(frameIdx) * step;
      const auto index0 = std::min<std::size_t>(static_cast<std::size_t>(srcPos), sourceFrames - 1);
      const auto index1 = std::min<std::size_t>(index0 + 1, sourceFrames - 1);
      const float frac = static_cast<float>(srcPos - static_cast<double>(index0));
      const float left = sourceStereo[index0 * 2] * (1.0f - frac) + sourceStereo[index1 * 2] * frac;
      const float right =
          sourceStereo[index0 * 2 + 1] * (1.0f - frac) + sourceStereo[index1 * 2 + 1] * frac;
      outputSamples[frameIdx * 2] = left;
      outputSamples[frameIdx * 2 + 1] = right;
    }
  }

  const std::size_t finalFrames = outputSamples.size() / MIX_CHANNEL_COUNT;
  const std::uint64_t durationMs =
      (static_cast<std::uint64_t>(finalFrames) * MILLIS_PER_SECOND) / MIX_SAMPLE_RATE_HZ;
  return {DecodedAudioBuffer{std::move(outputSamples), MIX_SAMPLE_RATE_HZ, durationMs}, {}};
}

struct WavFormatDescriptor {
  bool isFound = false;
  std::uint16_t audioFormat = 0;
  std::uint16_t channelCount = 0;
  std::uint32_t sampleRateHz = 0;
  std::uint16_t bitsPerSample = 0;
};

bool isSupportedWavFormat(const WavFormatDescriptor& format) noexcept {
  if (format.channelCount != MONO_CHANNELS && format.channelCount != STEREO_CHANNELS) {
    return false;
  }
  if (format.sampleRateHz < MIN_SAMPLE_RATE_HZ || format.sampleRateHz > MAX_SAMPLE_RATE_HZ) {
    return false;
  }
  if (format.audioFormat == WAV_FORMAT_PCM) {
    return format.bitsPerSample == BITS_8 || format.bitsPerSample == BITS_16 ||
           format.bitsPerSample == BITS_24 || format.bitsPerSample == BITS_32;
  }
  return format.audioFormat == WAV_FORMAT_IEEE_FLOAT && format.bitsPerSample == BITS_32;
}

std::vector<float> convertRawFramesToStereo(std::span<const std::uint8_t> pcmSlice,
                                            const WavFormatDescriptor& format) {
  const std::size_t bytesPerSample = format.bitsPerSample / BITS_8;
  const std::size_t frameStride = bytesPerSample * format.channelCount;
  const std::size_t frameCount = pcmSlice.size() / frameStride;

  std::vector<float> stereo(frameCount * MIX_CHANNEL_COUNT);
  for (std::size_t frameIdx = 0; frameIdx < frameCount; ++frameIdx) {
    const std::uint8_t* framePtr = pcmSlice.data() + (frameIdx * frameStride);
    const float left = decodeSampleToFloat(framePtr, format.audioFormat, format.bitsPerSample);
    const float right = format.channelCount == STEREO_CHANNELS
                            ? decodeSampleToFloat(framePtr + bytesPerSample, format.audioFormat,
                                                  format.bitsPerSample)
                            : left;
    stereo[frameIdx * 2] = left;
    stereo[frameIdx * 2 + 1] = right;
  }
  return stereo;
}

}  // namespace

AudioDecodeResult decodeWavBytes(std::span<const std::uint8_t> wavBytes) {
  if (wavBytes.size() < RIFF_HEADER_BYTES || !hasFourCc(wavBytes.data(), "RIFF") ||
      !hasFourCc(wavBytes.data() + CHUNK_HEADER_BYTES, "WAVE")) {
    return {std::nullopt, "Invalid WAV header (missing RIFF/WAVE signature)"};
  }

  WavFormatDescriptor format{};
  std::span<const std::uint8_t> pcmChunk{};
  std::size_t offset = RIFF_HEADER_BYTES;

  while (offset + CHUNK_HEADER_BYTES <= wavBytes.size()) {
    const std::uint8_t* headerPtr = wavBytes.data() + offset;
    const std::uint32_t chunkSize = readUint32Le(headerPtr + BYTES_PER_PCM32_SAMPLE);
    offset += CHUNK_HEADER_BYTES;
    if (chunkSize > wavBytes.size() - offset) {
      return {std::nullopt, "Truncated WAV chunk exceeds buffer length"};
    }

    if (hasFourCc(headerPtr, "fmt ") && chunkSize >= MIN_FMT_CHUNK_BYTES) {
      const std::uint8_t* fmtPtr = wavBytes.data() + offset;
      format.isFound = true;
      format.audioFormat = readUint16Le(fmtPtr);
      format.channelCount = readUint16Le(fmtPtr + FMT_CHANNELS_OFFSET);
      format.sampleRateHz = readUint32Le(fmtPtr + FMT_SAMPLE_RATE_OFFSET);
      format.bitsPerSample = readUint16Le(fmtPtr + FMT_BITS_PER_SAMPLE_OFFSET);
    } else if (hasFourCc(headerPtr, "data")) {
      pcmChunk = wavBytes.subspan(offset, chunkSize);
    }

    offset += chunkSize;
    if ((chunkSize & 1U) != 0 && offset < wavBytes.size()) {
      ++offset;
    }
  }

  if (!format.isFound || pcmChunk.empty()) {
    return {std::nullopt, "WAV payload missing fmt or audio data chunk"};
  }
  if (!isSupportedWavFormat(format)) {
    return {std::nullopt, "Unsupported WAV encoding, channel count, or sample rate"};
  }

  const std::vector<float> stereo = convertRawFramesToStereo(pcmChunk, format);
  return resampleToCanonicalStereo(stereo, format.sampleRateHz);
}

AudioDecodeResult decodeRawPcm16Bytes(std::span<const std::uint8_t> pcmBytes,
                                      std::uint32_t sourceSampleRateHz,
                                      std::uint16_t sourceChannels) {
  if (sourceChannels != MONO_CHANNELS && sourceChannels != STEREO_CHANNELS) {
    return {std::nullopt, "Raw PCM channel count must be 1 or 2"};
  }
  if (sourceSampleRateHz < MIN_SAMPLE_RATE_HZ || sourceSampleRateHz > MAX_SAMPLE_RATE_HZ) {
    return {std::nullopt, "Raw PCM sample rate must be between 8000 and 192000 Hz"};
  }
  const std::size_t frameStride = BYTES_PER_PCM16_SAMPLE * sourceChannels;
  if (pcmBytes.size() < frameStride || (pcmBytes.size() % frameStride) != 0) {
    return {std::nullopt, "Raw PCM16 payload size must be a positive multiple of frame size"};
  }

  WavFormatDescriptor format{true, WAV_FORMAT_PCM, sourceChannels, sourceSampleRateHz, BITS_16};
  const std::vector<float> stereo = convertRawFramesToStereo(pcmBytes, format);
  return resampleToCanonicalStereo(stereo, sourceSampleRateHz);
}

AudioDecodeResult decodeAudioPayload(std::span<const std::uint8_t> payloadBytes,
                                     std::string_view formatHint,
                                     std::uint32_t pcmSampleRateHz,
                                     std::uint16_t pcmChannels) {
  if (payloadBytes.empty()) {
    return {std::nullopt, "Audio payload is empty"};
  }
  if (payloadBytes.size() > MAX_AUDIO_FILE_BYTES) {
    return {std::nullopt, "Audio payload exceeds 64 MiB limit"};
  }

  const std::string normalizedHint = normalizeFormatHint(formatHint);
  if (normalizedHint == "pcm") {
    return decodeRawPcm16Bytes(payloadBytes, pcmSampleRateHz, pcmChannels);
  }

#ifdef ELYSIA_HAS_MINIAUDIO
  const auto encodingFormat = resolveMiniaudioEncodingFormat(normalizedHint);
  if (!encodingFormat.has_value()) {
    return {std::nullopt, "Unsupported audio format '" + std::string(formatHint) +
                              "' (supported: wav, mp3, flac, ogg, pcm)"};
  }

  ma_decoder_config config =
      ma_decoder_config_init(ma_format_f32, MIX_CHANNEL_COUNT, MIX_SAMPLE_RATE_HZ);
  config.encodingFormat = *encodingFormat;

  ma_decoder decoder{};
  const ma_result initRes =
      ma_decoder_init_memory(payloadBytes.data(), payloadBytes.size(), &config, &decoder);
  if (initRes != MA_SUCCESS) {
    return {std::nullopt, formatDecoderInitError("Failed to decode audio payload", initRes)};
  }
  MiniaudioDecoderGuard guard{&decoder};
  return drainMiniaudioDecoder(decoder);
#else
  if (normalizedHint.empty() || normalizedHint == "wav" || normalizedHint == "wave") {
    return decodeWavBytes(payloadBytes);
  }
  return {std::nullopt,
          "Unsupported audio format '" + std::string(formatHint) + "' (supported: wav, pcm)"};
#endif
}

AudioDecodeResult decodeAudioFile(const std::filesystem::path& validatedPath,
                                  std::string_view formatHint,
                                  std::uint32_t pcmSampleRateHz,
                                  std::uint16_t pcmChannels) {
  std::error_code ec;
  const std::uintmax_t fileSize = std::filesystem::file_size(validatedPath, ec);
  if (ec) {
    return {std::nullopt, "Unable to inspect audio file size"};
  }
  if (fileSize == 0 || fileSize > MAX_AUDIO_FILE_BYTES) {
    return {std::nullopt, "Audio file size is empty or exceeds 64 MiB limit"};
  }

  const std::string normalizedHint = normalizeFormatHint(formatHint);
  const std::string extHint =
      normalizedHint.empty() ? normalizeFormatHint(validatedPath.extension().string())
                             : normalizedHint;
  if (extHint == "pcm") {
    std::string ioError;
    auto fileBytes = readBoundedAudioFile(validatedPath, ioError);
    if (!fileBytes.has_value()) {
      return {std::nullopt, std::move(ioError)};
    }
    return decodeRawPcm16Bytes(*fileBytes, pcmSampleRateHz, pcmChannels);
  }

#ifdef ELYSIA_HAS_MINIAUDIO
  ma_encoding_format encodingFormat = ma_encoding_format_unknown;
  if (!normalizedHint.empty()) {
    const auto resolved = resolveMiniaudioEncodingFormat(normalizedHint);
    if (!resolved.has_value()) {
      return {std::nullopt, "Unsupported audio format '" + std::string(formatHint) +
                                "' (supported: wav, mp3, flac, ogg, pcm)"};
    }
    encodingFormat = *resolved;
  }

  ma_decoder_config config =
      ma_decoder_config_init(ma_format_f32, MIX_CHANNEL_COUNT, MIX_SAMPLE_RATE_HZ);
  config.encodingFormat = encodingFormat;

  ma_decoder decoder{};
  ma_result initRes = MA_ERROR;
#ifdef _WIN32
  if (encodingFormat == ma_encoding_format_vorbis) {
    // stb_vorbis has no native wchar_t file opener; route explicit Vorbis files through miniaudio's
    // built-in UTF-16 VFS so non-ASCII Windows paths decode reliably.
    initRes = ma_decoder_init_vfs_w(nullptr, validatedPath.c_str(), &config, &decoder);
  } else {
    initRes = ma_decoder_init_file_w(validatedPath.c_str(), &config, &decoder);
  }
#else
  initRes = ma_decoder_init_file(validatedPath.c_str(), &config, &decoder);
#endif
  if (initRes != MA_SUCCESS) {
    return {std::nullopt, formatDecoderInitError("Failed to decode audio file", initRes)};
  }
  MiniaudioDecoderGuard guard{&decoder};
  return drainMiniaudioDecoder(decoder);
#else
  std::string ioError;
  auto fileBytes = readBoundedAudioFile(validatedPath, ioError);
  if (!fileBytes.has_value()) {
    return {std::nullopt, std::move(ioError)};
  }
  return decodeAudioPayload(*fileBytes, formatHint, pcmSampleRateHz, pcmChannels);
#endif
}

std::optional<std::vector<std::uint8_t>> readBoundedAudioFile(
    const std::filesystem::path& validatedPath, std::string& errorOut) {
  std::error_code ec;
  const std::uintmax_t fileSize = std::filesystem::file_size(validatedPath, ec);
  if (ec) {
    errorOut = "Unable to inspect audio file size";
    return std::nullopt;
  }
  if (fileSize == 0 || fileSize > MAX_AUDIO_FILE_BYTES) {
    errorOut = "Audio file size is empty or exceeds 64 MiB limit";
    return std::nullopt;
  }

  std::ifstream stream(validatedPath, std::ios::binary);
  if (!stream.is_open()) {
    errorOut = "Unable to open audio file for reading";
    return std::nullopt;
  }

  std::vector<std::uint8_t> fileBytes(static_cast<std::size_t>(fileSize));
  stream.read(reinterpret_cast<char*>(fileBytes.data()),
              static_cast<std::streamsize>(fileBytes.size()));
  if (!stream || static_cast<std::size_t>(stream.gcount()) != fileBytes.size()) {
    errorOut = "Failed while reading audio file contents";
    return std::nullopt;
  }
  return fileBytes;
}

}  // namespace elysia::audio
