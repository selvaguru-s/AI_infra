// Package sse reads Server-Sent Events streams (used for every provider stream).
package sse

import (
	"bufio"
	"bytes"
	"io"
)

const maxEventBytes = 4 << 20

// Event is one SSE event: the optional "event:" name and the joined "data:" payload.
type Event struct {
	Name string
	Data []byte
}

type Reader struct{ r *bufio.Reader }

func NewReader(r io.Reader) *Reader { return &Reader{r: bufio.NewReaderSize(r, 64<<10)} }

// Next returns the next event, or io.EOF when the stream ends cleanly between events.
// Multiple data lines are joined with \n; comments (":") and id:/retry: fields are ignored;
// CRLF line endings are accepted; a final event without a trailing blank line is still returned.
func (s *Reader) Next() (*Event, error) {
	var name string
	var data []byte
	have := false
	for {
		line, err := s.r.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimRight(line, "\r\n")
			switch {
			case len(line) == 0: // blank line ends the event
				if have {
					return &Event{Name: name, Data: data}, nil
				}
			case line[0] == ':':
			case bytes.HasPrefix(line, []byte("data:")):
				v := bytes.TrimPrefix(bytes.TrimPrefix(line, []byte("data:")), []byte(" "))
				if have {
					data = append(data, '\n')
				}
				data = append(data, v...)
				have = true
				if len(data) > maxEventBytes {
					return nil, io.ErrShortBuffer
				}
			case bytes.HasPrefix(line, []byte("event:")):
				name = string(bytes.TrimSpace(bytes.TrimPrefix(line, []byte("event:"))))
			}
		}
		if err != nil {
			if err == io.EOF && have {
				return &Event{Name: name, Data: data}, nil
			}
			return nil, err
		}
	}
}
