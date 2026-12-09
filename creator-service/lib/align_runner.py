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
import json
import sys


def main():
    audio_path, text_path, out_path, model_path = sys.argv[1:5]
    from ctc_forced_aligner import AlignmentSingleton

    aligner = AlignmentSingleton(model_path=model_path)
    srt_path = out_path + ".srt"
    aligner.generate_srt(audio_path, text_path, srt_path, language="eng")
    words = aligner.word_timestamps or []
    out = [
        {"text": w["text"], "start": float(w["start"]), "end": float(w["end"])}
        for w in words
    ]
    with open(out_path, "w") as f:
        json.dump(out, f)
    print("aligned %d words" % len(out))


if __name__ == "__main__":
    main()
