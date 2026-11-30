"""The security sidecar: small classifiers behind one HTTP call (Phase 4, G6).

The gateway sends it short pieces of text (the "judge view": never a whole request) and gets back, per piece and per detector, a label and a
score. It never stores or logs the text. G6 ships the service with a deterministic MOCK backend, so development, CI and the end-to-end tests
never need model weights; G7 adds the real ONNX models behind the same contract.
"""
