#!/usr/bin/env python3
# Forced-alignment runner for the standalone Creator service.
#
# Engine: ctc-forced-aligner (ONNX wav2vec2 CTC forced aligner).
# It replaced aeneas behind this boundary after the Dec 9, 2026
# proof attempt: aeneas 1.7.3 cannot build on Python 3.14
# (its setup needs numpy.distutils, removed in numpy 2, and
# numpy <2 ships no Python 3.14 wheels), and the aeneas-ng fork
# fails linking its Festival wrapper without Festival system
# libraries. ctc-forced-aligner does the same job (align KNOWN
# text; no transcription) on the modern stack the toolchain
# venv already carries (librosa, onnxruntime, numpy).
#
# Usage: align_runner.py AUDIO.wav TEXT.txt OUT.json MODEL.onnx
# Writes OUT.json: [{"text": ..., "start": sec, "end": sec}, ...]
# one entry per aligned word, in order. The model file is
# downloaded next to MODEL.onnx's directory on first use by the
# library itself.
#
# Chunking (Dec 9, 2026, the OOM fix): the runner used to hand
# the WHOLE song to generate_srt in one pass. wav2vec2's
# self-attention grows with the square of the frame count, so a
# ~4-minute song ballooned this process to ~4.0 GB RSS and the
# kernel OOM killer took the whole service unit down with it
# (PlexServer, job cj-mxh2wsor-3dbbdd, 23:54 EST). The runner
# now aligns the song in ~40-second chunks inside ONE process
# (the model loads once; per-chunk inference memory is bounded
# by the chunk, not the song). Text lines are split across
# chunks by token share, so each chunk holds roughly its slice
# of the singing; chunk word times are offset back onto the
# song timeline. A line sung across a chunk boundary can land
# slightly off — the draft is a draft, and the sync editor is
# where it is corrected, as with every other approximation in
# this pipeline.
#
# Progress protocol on stdout (consumed by lib/align.js):
#   CHUNKS <n>   printed once, after planning
#   CHUNK <k>    printed after chunk k completes (1-based)
import gc
import json
import os
import shutil
import sys
import wave

CHUNK_SECONDS = 40.0


def read_lines(text_path):
    with open(text_path) as f:
        return [ln.rstrip("\n") for ln in f if ln.strip()]


def plan_chunks(lines, duration):
    """Split lines into (lines, start, end) chunks.

    Boundaries are proportional: a chunk's time window is its
    lines' share of the song's total token count, applied to
    the total duration. Lines are atomic (never split), and
    there is never more than one chunk per line.
    """
    if not lines or duration <= 0:
        return [(lines, 0.0, duration)] if lines else []
    tokens = [max(1, len(ln.split())) for ln in lines]
    total_tokens = float(sum(tokens))
    n_chunks = int(duration // CHUNK_SECONDS) + (1 if duration % CHUNK_SECONDS else 0)
    n_chunks = max(1, min(n_chunks, len(lines)))
    chunks = []
    idx = 0
    used = 0
    for k in range(n_chunks):
        if k == n_chunks - 1:
            take = len(lines) - idx
        else:
            # Take lines until the cumulative token share
            # crosses this chunk's share of the song — at least
            # one line, and never so many that a later chunk
            # would be left empty.
            target = total_tokens * (k + 1) / n_chunks
            max_take = (len(lines) - idx) - (n_chunks - k - 1)
            take = 0
            acc = used
            while take < max_take and (take == 0 or acc < target):
                acc += tokens[idx + take]
                take += 1
        start = duration * used / total_tokens
        used += sum(tokens[idx:idx + take])
        end = duration * used / total_tokens
        chunks.append((lines[idx:idx + take], start, end))
        idx += take
    return chunks


def write_slice(src_path, start, end, dst_path):
    with wave.open(src_path, "rb") as w:
        params = w.getparams()
        sr = w.getframerate()
        start_f = int(start * sr)
        end_f = min(w.getnframes(), int(round(end * sr)))
        w.setpos(start_f)
        frames = w.readframes(max(0, end_f - start_f))
    with wave.open(dst_path, "wb") as out:
        out.setparams(params)
        out.writeframes(frames)


def main():
    audio_path, text_path, out_path, model_path = sys.argv[1:5]
    from ctc_forced_aligner import AlignmentSingleton

    lines = read_lines(text_path)
    with wave.open(audio_path, "rb") as w:
        duration = w.getnframes() / float(w.getframerate())
    chunks = plan_chunks(lines, duration)
    print("CHUNKS %d" % len(chunks), flush=True)

    aligner = AlignmentSingleton(model_path=model_path)
    words = []
    tmp_dir = out_path + ".chunks"
    os.makedirs(tmp_dir, exist_ok=True)
    try:
        for k, (chunk_lines, start, end) in enumerate(chunks):
            wav_slice = os.path.join(tmp_dir, "chunk.wav")
            txt_slice = os.path.join(tmp_dir, "chunk.txt")
            srt_slice = os.path.join(tmp_dir, "chunk.srt")
            write_slice(audio_path, start, end, wav_slice)
            with open(txt_slice, "w") as f:
                f.write("\n".join(chunk_lines) + "\n")
            aligner.generate_srt(wav_slice, txt_slice, srt_slice, language="eng")
            # word_timestamps reflects the most recent
            # generate_srt call; shift this chunk's words back
            # onto the song timeline before the next call.
            for wdict in aligner.word_timestamps or []:
                words.append({
                    "text": wdict["text"],
                    "start": float(wdict["start"]) + start,
                    "end": float(wdict["end"]) + start,
                })
            print("CHUNK %d" % (k + 1), flush=True)
            gc.collect()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    with open(out_path, "w") as f:
        json.dump(words, f)
    print("aligned %d words" % len(words))


if __name__ == "__main__":
    main()
