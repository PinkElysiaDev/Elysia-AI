#include "elysia/live2d/image_header.hpp"

#include <array>
#include <cstring>
#include <fstream>
#include <vector>

namespace elysia::live2d {

namespace {

constexpr std::array<std::uint8_t, 8> PNG_SIGNATURE{
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
constexpr std::size_t PNG_MIN_HEADER_BYTES = 24;
constexpr std::size_t PNG_IHDR_LEN_OFFSET = 8;
constexpr std::size_t PNG_IHDR_TYPE_OFFSET = 12;
constexpr std::size_t PNG_WIDTH_OFFSET = 16;
constexpr std::size_t PNG_HEIGHT_OFFSET = 20;
constexpr std::uint32_t PNG_IHDR_EXPECTED_LEN = 13;
constexpr std::size_t FOURCC_BYTES = 4;

constexpr std::uint8_t JPEG_MARKER_PREFIX = 0xFF;
constexpr std::uint8_t JPEG_STUFFED_ZERO_BYTE = 0x00;
constexpr std::uint8_t JPEG_SOI_MARKER = 0xD8;
constexpr std::uint8_t JPEG_EOI_MARKER = 0xD9;
constexpr std::uint8_t JPEG_SOS_MARKER = 0xDA;
constexpr std::uint8_t JPEG_TEM_MARKER = 0x01;
constexpr std::uint8_t JPEG_RST0_MARKER = 0xD0;
constexpr std::uint8_t JPEG_RST7_MARKER = 0xD7;
constexpr std::uint8_t JPEG_SOF_RANGE_MIN = 0xC0;
constexpr std::uint8_t JPEG_SOF_RANGE_MAX = 0xCF;
constexpr std::uint8_t JPEG_DHT_MARKER = 0xC4;
constexpr std::uint8_t JPEG_JPG_MARKER = 0xC8;
constexpr std::uint8_t JPEG_DAC_MARKER = 0xCC;
constexpr std::size_t JPEG_MIN_SOI_BYTES = 2;
constexpr std::size_t JPEG_SEG_LEN_BYTES = 2;
constexpr std::size_t JPEG_MIN_SOF_SEG_LEN = 7;
constexpr std::size_t JPEG_SOF_HEIGHT_OFFSET = 3;
constexpr std::size_t JPEG_SOF_WIDTH_OFFSET = 5;
constexpr std::size_t MAX_JPEG_SEGMENTS = 1024;
constexpr std::size_t MAX_HEADER_READ_BYTES = 256 * 1024;

constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;

std::uint16_t readUint16Be(const std::uint8_t* ptr) noexcept {
  return static_cast<std::uint16_t>((static_cast<std::uint16_t>(ptr[0]) << SHIFT_8) | ptr[1]);
}

std::uint32_t readUint32Be(const std::uint8_t* ptr) noexcept {
  return (static_cast<std::uint32_t>(ptr[0]) << SHIFT_24) |
         (static_cast<std::uint32_t>(ptr[1]) << SHIFT_16) |
         (static_cast<std::uint32_t>(ptr[2]) << SHIFT_8) | static_cast<std::uint32_t>(ptr[3]);
}

bool isJpegSofMarker(std::uint8_t marker) noexcept {
  return marker >= JPEG_SOF_RANGE_MIN && marker <= JPEG_SOF_RANGE_MAX &&
         marker != JPEG_DHT_MARKER && marker != JPEG_JPG_MARKER && marker != JPEG_DAC_MARKER;
}

bool isJpegStandaloneMarker(std::uint8_t marker) noexcept {
  return marker == JPEG_TEM_MARKER ||
         (marker >= JPEG_RST0_MARKER && marker <= JPEG_RST7_MARKER);
}

ImageHeaderResult parsePngHeader(std::span<const std::uint8_t> bytes) {
  if (bytes.size() < PNG_MIN_HEADER_BYTES) {
    return {std::nullopt, "Truncated PNG header"};
  }
  const std::uint32_t ihdrLength = readUint32Be(bytes.data() + PNG_IHDR_LEN_OFFSET);
  if (ihdrLength != PNG_IHDR_EXPECTED_LEN ||
      std::memcmp(bytes.data() + PNG_IHDR_TYPE_OFFSET, "IHDR", FOURCC_BYTES) != 0) {
    return {std::nullopt, "Invalid PNG IHDR chunk"};
  }

  const std::uint32_t width = readUint32Be(bytes.data() + PNG_WIDTH_OFFSET);
  const std::uint32_t height = readUint32Be(bytes.data() + PNG_HEIGHT_OFFSET);
  if (width == 0 || height == 0) {
    return {std::nullopt, "PNG dimensions must be positive"};
  }
  return {ImageDimensions{width, height, "png"}, {}};
}

ImageHeaderResult parseJpegHeader(std::span<const std::uint8_t> bytes) {
  std::size_t offset = JPEG_MIN_SOI_BYTES;
  for (std::size_t segCount = 0; segCount < MAX_JPEG_SEGMENTS && offset < bytes.size();
       ++segCount) {
    if (bytes[offset] != JPEG_MARKER_PREFIX) {
      return {std::nullopt, "Unexpected non-marker bytes in JPEG header"};
    }
    while (offset < bytes.size() && bytes[offset] == JPEG_MARKER_PREFIX) {
      ++offset;
    }
    if (offset >= bytes.size()) {
      break;
    }

    const std::uint8_t marker = bytes[offset++];
    if (marker == JPEG_STUFFED_ZERO_BYTE || marker == JPEG_SOI_MARKER) {
      return {std::nullopt, "Illegal JPEG marker in header stream"};
    }
    if (marker == JPEG_EOI_MARKER || marker == JPEG_SOS_MARKER) {
      return {std::nullopt, "JPEG stream ended before SOF dimension marker"};
    }
    if (isJpegStandaloneMarker(marker)) {
      continue;
    }
    if (offset + JPEG_SEG_LEN_BYTES > bytes.size()) {
      return {std::nullopt, "Truncated JPEG segment length"};
    }

    const std::uint16_t segmentLength = readUint16Be(bytes.data() + offset);
    if (segmentLength < JPEG_SEG_LEN_BYTES || offset + segmentLength > bytes.size()) {
      return {std::nullopt, "Invalid or truncated JPEG segment"};
    }
    if (isJpegSofMarker(marker)) {
      if (segmentLength < JPEG_MIN_SOF_SEG_LEN) {
        return {std::nullopt, "Truncated JPEG SOF marker"};
      }
      const std::uint16_t height = readUint16Be(bytes.data() + offset + JPEG_SOF_HEIGHT_OFFSET);
      const std::uint16_t width = readUint16Be(bytes.data() + offset + JPEG_SOF_WIDTH_OFFSET);
      if (width == 0 || height == 0) {
        return {std::nullopt, "JPEG dimensions must be positive"};
      }
      return {ImageDimensions{width, height, "jpeg"}, {}};
    }
    offset += segmentLength;
  }
  return {std::nullopt, "JPEG SOF dimension marker not found within header scan budget"};
}

}  // namespace

ImageHeaderResult parseImageHeaderBytes(std::span<const std::uint8_t> bytes) {
  if (bytes.size() >= PNG_SIGNATURE.size() &&
      std::memcmp(bytes.data(), PNG_SIGNATURE.data(), PNG_SIGNATURE.size()) == 0) {
    return parsePngHeader(bytes);
  }
  if (bytes.size() >= JPEG_MIN_SOI_BYTES && bytes[0] == JPEG_MARKER_PREFIX &&
      bytes[1] == JPEG_SOI_MARKER) {
    return parseJpegHeader(bytes);
  }
  return {std::nullopt, "Unsupported or forged image signature (expected PNG or JPEG)"};
}

ImageHeaderResult inspectImageHeaderFile(const std::filesystem::path& filePath) {
  std::ifstream stream(filePath, std::ios::binary);
  if (!stream.is_open()) {
    return {std::nullopt, "Unable to open texture image file"};
  }

  std::vector<std::uint8_t> prefix(MAX_HEADER_READ_BYTES);
  stream.read(reinterpret_cast<char*>(prefix.data()),
              static_cast<std::streamsize>(prefix.size()));
  const auto bytesRead = static_cast<std::size_t>(stream.gcount());
  if (bytesRead == 0) {
    return {std::nullopt, "Texture image file is empty"};
  }
  prefix.resize(bytesRead);
  return parseImageHeaderBytes(prefix);
}

}  // namespace elysia::live2d
