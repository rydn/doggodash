#!/bin/sh
# Regenerates the playback test fixtures: three contiguous 4 s fMP4 segments (H.264 160x90
# 10 fps, keyframe every 1 s, AAC 16 kHz mono) written the way the recorder writes them (segment
# muxer, reset timestamps, movflags=+frag_keyframe+empty_moov+default_base_moof), so each file
# is ftyp + moov followed by moof/mdat pairs. Synthetic test pattern only.
set -eu
cd "$(dirname "$0")"
ffmpeg -hide_banner -nostdin -loglevel error -y \
  -f lavfi -i "testsrc2=size=160x90:rate=10" \
  -f lavfi -i "sine=frequency=440:sample_rate=16000" \
  -t 12 -map 0:v:0 -map 1:a:0 \
  -c:v libx264 -preset veryfast -profile:v baseline -pix_fmt yuv420p \
  -g 10 -keyint_min 10 -sc_threshold 0 \
  -c:a aac -b:a 32k -ar 16000 -ac 1 \
  -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -f segment -segment_time 4 -reset_timestamps 1 \
  -segment_format mp4 \
  -segment_format_options movflags=+frag_keyframe+empty_moov+default_base_moof \
  seg-%d.mp4
