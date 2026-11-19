package bedrock

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
)

// AWS event-stream framing (application/vnd.amazon.eventstream), used by ConverseStream:
//
//	| total length u32 | headers length u32 | prelude CRC32 u32 | headers | payload | message CRC32 u32 |
//
// all integers big endian; the prelude CRC covers the first 8 bytes, the message CRC covers everything before it.
// Each header is: name length u8, name, value type u8, value (type 7 = string: u16 length + bytes).
const (
	preludeLen  = 12
	trailerLen  = 4
	maxMessage  = 24 << 20 // AWS caps a frame at 16 MB; anything bigger is a corrupt length, not something to allocate
	headerTrue  = 0
	headerFalse = 1
	headerByte  = 2
	headerShort = 3
	headerInt   = 4
	headerLong  = 5
	headerBytes = 6
	headerStr   = 7
	headerTime  = 8
	headerUUID  = 9
)

// ErrCorrupt means a frame failed its length or CRC checks: the stream cannot be trusted any further.
var ErrCorrupt = errors.New("corrupt event stream frame")

// Message is one decoded frame. Headers keeps string-valued headers only (":message-type", ":event-type",
// ":exception-type", ":error-code" ...); other header types are validated and skipped.
type Message struct {
	Headers map[string]string
	Payload []byte
}

// Decoder reads frames from an io.Reader.
type Decoder struct{ r io.Reader }

func NewDecoder(r io.Reader) *Decoder { return &Decoder{r: r} }

// Next returns the next frame. io.EOF means the stream ended cleanly BETWEEN frames; io.ErrUnexpectedEOF means
// it was cut inside a frame; an error wrapping ErrCorrupt means a length or CRC check failed.
func (d *Decoder) Next() (*Message, error) {
	var pre [preludeLen]byte
	if _, err := io.ReadFull(d.r, pre[:]); err != nil {
		return nil, err // io.EOF if nothing was read, io.ErrUnexpectedEOF if cut inside the prelude
	}
	total, hlen := binary.BigEndian.Uint32(pre[0:4]), binary.BigEndian.Uint32(pre[4:8])
	if crc32.ChecksumIEEE(pre[0:8]) != binary.BigEndian.Uint32(pre[8:12]) {
		return nil, fmt.Errorf("%w: prelude checksum mismatch", ErrCorrupt)
	}
	if total < preludeLen+trailerLen || total > maxMessage || uint64(hlen) > uint64(total)-preludeLen-trailerLen {
		return nil, fmt.Errorf("%w: impossible lengths (total %d, headers %d)", ErrCorrupt, total, hlen)
	}
	rest := make([]byte, total-preludeLen)
	if _, err := io.ReadFull(d.r, rest); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	sum := crc32.NewIEEE()
	sum.Write(pre[:])
	sum.Write(rest[:len(rest)-trailerLen])
	if sum.Sum32() != binary.BigEndian.Uint32(rest[len(rest)-trailerLen:]) {
		return nil, fmt.Errorf("%w: message checksum mismatch", ErrCorrupt)
	}
	headers, err := parseHeaders(rest[:hlen])
	if err != nil {
		return nil, err
	}
	return &Message{Headers: headers, Payload: rest[hlen : len(rest)-trailerLen]}, nil
}

func parseHeaders(b []byte) (map[string]string, error) {
	out := map[string]string{}
	for len(b) > 0 {
		n := int(b[0])
		if len(b) < 1+n+1 {
			return nil, fmt.Errorf("%w: truncated header", ErrCorrupt)
		}
		name, typ := string(b[1:1+n]), b[1+n]
		b = b[2+n:]
		size := 0
		switch typ {
		case headerTrue, headerFalse:
		case headerByte:
			size = 1
		case headerShort:
			size = 2
		case headerInt:
			size = 4
		case headerLong, headerTime:
			size = 8
		case headerUUID:
			size = 16
		case headerBytes, headerStr:
			if len(b) < 2 {
				return nil, fmt.Errorf("%w: truncated header value", ErrCorrupt)
			}
			size = 2 + int(binary.BigEndian.Uint16(b))
		default:
			return nil, fmt.Errorf("%w: unknown header type %d", ErrCorrupt, typ)
		}
		if len(b) < size {
			return nil, fmt.Errorf("%w: truncated header value", ErrCorrupt)
		}
		if typ == headerStr {
			out[name] = string(b[2:size])
		}
		b = b[size:]
	}
	return out, nil
}

// EncodeMessage builds one frame with string headers (for the mock server and tests). Header order is kept.
func EncodeMessage(headers [][2]string, payload []byte) []byte {
	var h []byte
	for _, kv := range headers {
		h = append(h, byte(len(kv[0])))
		h = append(h, kv[0]...)
		h = append(h, headerStr)
		h = binary.BigEndian.AppendUint16(h, uint16(len(kv[1])))
		h = append(h, kv[1]...)
	}
	total := preludeLen + len(h) + len(payload) + trailerLen
	out := binary.BigEndian.AppendUint32(nil, uint32(total))
	out = binary.BigEndian.AppendUint32(out, uint32(len(h)))
	out = binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(out))
	out = append(out, h...)
	out = append(out, payload...)
	return binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(out))
}

// EventFrame and ExceptionFrame build the two frame kinds Bedrock sends.
func EventFrame(eventType string, payload []byte) []byte {
	return EncodeMessage([][2]string{{":event-type", eventType}, {":content-type", "application/json"}, {":message-type", "event"}}, payload)
}

func ExceptionFrame(exceptionType string, payload []byte) []byte {
	return EncodeMessage([][2]string{{":exception-type", exceptionType}, {":content-type", "application/json"}, {":message-type", "exception"}}, payload)
}
