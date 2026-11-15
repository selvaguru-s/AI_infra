package sse

import (
	"io"
	"strings"
	"testing"
)

func all(t *testing.T, in string) []Event {
	t.Helper()
	r := NewReader(strings.NewReader(in))
	var out []Event
	for {
		e, err := r.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, *e)
	}
}

func TestReaderEvents(t *testing.T) {
	got := all(t, "event: message_start\ndata: {\"a\":1}\n\n: comment\n\ndata: plain\r\n\r\nid: 7\nevent: x\ndata: l1\ndata: l2\n\ndata: tail-no-blank")
	want := []Event{{"message_start", []byte(`{"a":1}`)}, {"", []byte("plain")}, {"x", []byte("l1\nl2")}, {"", []byte("tail-no-blank")}}
	if len(got) != len(want) {
		t.Fatalf("got %d events: %+v", len(got), got)
	}
	for i := range want {
		if got[i].Name != want[i].Name || string(got[i].Data) != string(want[i].Data) {
			t.Errorf("event %d: %+v want %+v", i, got[i], want[i])
		}
	}
}

func TestReaderEmptyAndNameWithoutData(t *testing.T) {
	if len(all(t, "")) != 0 || len(all(t, "\n\n: only comments\n\n")) != 0 || len(all(t, "event: x\n\n")) != 0 {
		t.Fatal("events without data must not be emitted")
	}
}

func TestReaderOversizedEvent(t *testing.T) {
	r := NewReader(strings.NewReader("data: " + strings.Repeat("a", maxEventBytes+10) + "\n\n"))
	if _, err := r.Next(); err == nil || err == io.EOF {
		t.Fatalf("want a size error, got %v", err)
	}
}
