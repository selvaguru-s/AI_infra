package openai

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const filteredAnswer = `{"id":"c1","object":"chat.completion","model":"m","choices":[{"index":0,"finish_reason":"content_filter","message":{"role":"assistant","content":""},"content_filter_results":{"violence":{"filtered":true,"severity":"medium"}}}],"usage":{"prompt_tokens":5,"completion_tokens":0,"total_tokens":5}}`

func TestFilteredAnswerIsNotedAndPassedThroughUnchanged(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(filteredAnswer)) }))
	defer srv.Close()
	ctx, n := gwctx.WithFilterNote(context.Background())
	res, err := New().Chat(ctx, call(t, srv.URL, "gpt-5-mini", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
	if err != nil || string(res.Body) != filteredAnswer {
		t.Fatalf("the body must reach the caller untouched: %v", err)
	}
	if w, d := n.Get(); w != "output" || d != `{"violence":"medium"}` {
		t.Fatalf("got %q %q", w, d)
	}
}

func TestCleanAnswerNotesNothing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(okBody)) }))
	defer srv.Close()
	ctx, n := gwctx.WithFilterNote(context.Background())
	if _, err := New().Chat(ctx, call(t, srv.URL, "gpt-5-mini", `{"model":"m","messages":[{"role":"user","content":"x"}]}`)); err != nil {
		t.Fatal(err)
	}
	if w, _ := n.Get(); w != "" {
		t.Fatalf("nothing was filtered, got %q", w)
	}
}

func TestPromptRefusalKeepsTheCategories(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		w.Write([]byte(`{"error":{"message":"filtered","code":"content_filter","innererror":{"content_filter_result":{"hate":{"filtered":true,"severity":"high"},"violence":{"filtered":false,"severity":"safe"}}}}}`))
	}))
	defer srv.Close()
	_, err := New().Chat(context.Background(), call(t, srv.URL, "gpt-5-mini", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
	var pe *providers.Error
	if !errors.As(err, &pe) || pe.Kind != providers.KindBadRequest || pe.Code != "content_filter" || len(pe.Filter) != 1 || pe.Filter["hate"] != "high" {
		t.Fatalf("got %+v", pe)
	}
}

func TestStreamNotesTheFilteredAnswer(t *testing.T) {
	body := "data: {\"id\":\"\",\"choices\":[],\"prompt_filter_results\":[{\"prompt_index\":0,\"content_filter_results\":{\"hate\":{\"filtered\":false,\"severity\":\"safe\"}}}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"content_filter\",\"content_filter_results\":{\"self_harm\":{\"filtered\":true,\"severity\":\"high\"}}}]}\n\n" +
		"data: [DONE]\n\n"
	srv := sseServer(t, body, nil)
	defer srv.Close()
	ctx, n := gwctx.WithFilterNote(context.Background())
	st, err := New().ChatStream(ctx, call(t, srv.URL, "gpt-5-mini", `{"model":"m","stream":true,"messages":[{"role":"user","content":"x"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if w, _ := n.Get(); w != "" {
		t.Fatal("nothing is noted before the filtered chunk arrives")
	}
	chunks := 0
	for {
		_, err := st.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		chunks++
	}
	if chunks != 2 { // the leading prompt_filter_results chunk is still dropped
		t.Fatalf("chunks: %d", chunks)
	}
	if w, d := n.Get(); w != "output" || d != `{"self_harm":"high"}` {
		t.Fatalf("got %q %q", w, d)
	}
}
