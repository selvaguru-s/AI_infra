package server

import (
	"fmt"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
)

// kindLabel is how a model kind is named in an error message, and whether its models are callable at all.
var kindLabel = map[string]string{
	"chat": "a chat model", "embeddings": "an embeddings model", "audio": "an audio chat model", "image": "an image model", "video": "a video model",
	"stt": "a speech-to-text model", "tts": "a text-to-speech model", "realtime": "a realtime model", "rerank": "a rerank model", "ocr": "a document (OCR) model",
}

var kindPlural = map[string]string{
	"audio": "Audio chat", "image": "Image", "video": "Video", "stt": "Speech-to-text", "tts": "Text-to-speech", "realtime": "Realtime", "rerank": "Rerank", "ocr": "Document (OCR)",
}

// callableKind says whether the gateway serves a kind of model today (chat completions, responses, messages and embeddings).
func callableKind(kind string) bool { return kind == "chat" || kind == "embeddings" }

// kindProblem returns "" when the model's kind fits the endpoint (want is "chat" or "embeddings"), else the plain-words reason for a 400 model_not_supported.
func kindProblem(m *catalog.Model, want string) string {
	k := m.EffectiveKind()
	if k == want {
		return ""
	}
	label := kindLabel[k]
	if label == "" {
		label = "a '" + k + "' model"
	}
	switch k {
	case "chat":
		return fmt.Sprintf("The model '%s' is %s, not an embeddings model. Use /v1/chat/completions.", m.PublicName, label)
	case "embeddings":
		return fmt.Sprintf("The model '%s' is %s, not a chat model. Use /v1/embeddings.", m.PublicName, label)
	}
	plural := kindPlural[k]
	if plural == "" {
		plural = "Models of this kind"
	}
	return fmt.Sprintf("The model '%s' is %s. %s models are not available yet.", m.PublicName, label, plural)
}
