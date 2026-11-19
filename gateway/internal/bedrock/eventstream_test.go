package bedrock

import (
	"bytes"
	"encoding/hex"
	"errors"
	"io"
	"testing"
	"testing/iotest"
)

// Frames computed INDEPENDENTLY of EncodeMessage, with Python's zlib.crc32 and struct (see the 1.21b notes in PROGRESS.md),
// so an encoder and decoder that agree with each other but not with AWS cannot both pass.
const (
	vecDelta     = "0000009400000057b4ab9aee0b3a6576656e742d74797065070011636f6e74656e74426c6f636b44656c74610d3a636f6e74656e742d747970650700106170706c69636174696f6e2f6a736f6e0d3a6d6573736167652d747970650700056576656e747b22636f6e74656e74426c6f636b496e646578223a302c2264656c7461223a7b2274657874223a224869227d7d1f944657"
	vecException = "0000008800000061de0175f40f3a657863657074696f6e2d747970650700137468726f74746c696e67457863657074696f6e0d3a636f6e74656e742d747970650700106170706c69636174696f6e2f6a736f6e0d3a6d6573736167652d74797065070009657863657074696f6e7b226d657373616765223a22736c6f7720646f776e227d832ee072"
)

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDecodesFramesComputedByAnIndependentImplementation(t *testing.T) {
	d := NewDecoder(bytes.NewReader(append(mustHex(t, vecDelta), mustHex(t, vecException)...)))
	m, err := d.Next()
	if err != nil {
		t.Fatal(err)
	}
	if m.Headers[":event-type"] != "contentBlockDelta" || m.Headers[":message-type"] != "event" || m.Headers[":content-type"] != "application/json" ||
		string(m.Payload) != `{"contentBlockIndex":0,"delta":{"text":"Hi"}}` {
		t.Errorf("event frame: %v %s", m.Headers, m.Payload)
	}
	m, err = d.Next()
	if err != nil {
		t.Fatal(err)
	}
	if m.Headers[":message-type"] != "exception" || m.Headers[":exception-type"] != "throttlingException" || string(m.Payload) != `{"message":"slow down"}` {
		t.Errorf("exception frame: %v %s", m.Headers, m.Payload)
	}
	if _, err := d.Next(); err != io.EOF {
		t.Errorf("clean end between frames must be io.EOF, got %v", err)
	}
	// and our encoder produces exactly the same bytes
	got := EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"Hi"}}`))
	if !bytes.Equal(got, mustHex(t, vecDelta)) {
		t.Errorf("EventFrame differs from the independent vector:\n got %x\nwant %s", got, vecDelta)
	}
	if got := ExceptionFrame("throttlingException", []byte(`{"message":"slow down"}`)); !bytes.Equal(got, mustHex(t, vecException)) {
		t.Errorf("ExceptionFrame differs from the independent vector:\n got %x\nwant %s", got, vecException)
	}
}

func TestDecoderToleratesTinyReads(t *testing.T) {
	d := NewDecoder(iotest.OneByteReader(bytes.NewReader(mustHex(t, vecDelta))))
	if m, err := d.Next(); err != nil || m.Headers[":event-type"] != "contentBlockDelta" {
		t.Fatalf("%v %v", m, err)
	}
}

func TestCorruptionIsDetected(t *testing.T) {
	good := mustHex(t, vecDelta)
	flip := func(i int) []byte { b := append([]byte{}, good...); b[i] ^= 0x01; return b }
	cases := map[string][]byte{
		"flipped bit in the prelude crc":  flip(9),
		"flipped bit in the total length": flip(3),
		"flipped bit in a header":         flip(20),
		"flipped bit in the payload":      flip(len(good) - 10),
		"flipped bit in the message crc":  flip(len(good) - 1),
	}
	for name, b := range cases {
		if _, err := NewDecoder(bytes.NewReader(b)).Next(); !errors.Is(err, ErrCorrupt) {
			t.Errorf("%s: want ErrCorrupt, got %v", name, err)
		}
	}
	// impossible lengths with a VALID prelude crc: still refused, and nothing huge is allocated
	huge := EncodeMessage(nil, nil)
	huge[0], huge[1], huge[2], huge[3] = 0x7f, 0xff, 0xff, 0xff
	fixCRC(huge)
	if _, err := NewDecoder(bytes.NewReader(huge)).Next(); !errors.Is(err, ErrCorrupt) {
		t.Errorf("a 2 GB length must be refused as corrupt, got %v", err)
	}
	short := EncodeMessage(nil, nil)
	short[3] = 8 // total smaller than prelude + trailer
	fixCRC(short)
	if _, err := NewDecoder(bytes.NewReader(short)).Next(); !errors.Is(err, ErrCorrupt) {
		t.Errorf("a total length below 16 must be refused, got %v", err)
	}
	longHdr := EncodeMessage(nil, nil)
	longHdr[7] = 200 // headers longer than the frame
	fixCRC(longHdr)
	if _, err := NewDecoder(bytes.NewReader(longHdr)).Next(); !errors.Is(err, ErrCorrupt) {
		t.Errorf("headers longer than the frame must be refused, got %v", err)
	}
}

// fixCRC recomputes the prelude checksum after a test edits the first 8 bytes.
func fixCRC(b []byte) {
	c := crc32IEEE(b[:8])
	b[8], b[9], b[10], b[11] = byte(c>>24), byte(c>>16), byte(c>>8), byte(c)
}

func TestTruncationIsNotACleanEnd(t *testing.T) {
	good := mustHex(t, vecDelta)
	for _, n := range []int{5, 12, 30, len(good) - 1} {
		if _, err := NewDecoder(bytes.NewReader(good[:n])).Next(); !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("cut at %d bytes: want io.ErrUnexpectedEOF, got %v", n, err)
		}
	}
	if _, err := NewDecoder(bytes.NewReader(nil)).Next(); err != io.EOF {
		t.Errorf("empty stream: want io.EOF, got %v", err)
	}
}

func TestOtherHeaderTypesAreSkipped(t *testing.T) {
	// headers of every non-string type, then the string we care about: ":event-type" must still be found
	var h []byte
	add := func(name string, typ byte, val ...byte) {
		h = append(h, byte(len(name)))
		h = append(h, name...)
		h = append(h, typ)
		h = append(h, val...)
	}
	add("t", headerTrue)
	add("f", headerFalse)
	add("b", headerByte, 1)
	add("s", headerShort, 0, 2)
	add("i", headerInt, 0, 0, 0, 4)
	add("l", headerLong, 0, 0, 0, 0, 0, 0, 0, 8)
	add("x", headerBytes, 0, 2, 9, 9)
	add("ts", headerTime, 0, 0, 0, 0, 0, 0, 0, 1)
	add("u", headerUUID, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16)
	add(":event-type", headerStr, 0, 3, 'a', 'b', 'c')
	frame := rebuild(h, []byte("p")) // lengths and checksums built from raw header bytes, not through EncodeMessage
	m, err := NewDecoder(bytes.NewReader(frame)).Next()
	if err != nil || m.Headers[":event-type"] != "abc" || string(m.Payload) != "p" || len(m.Headers) != 1 {
		t.Fatalf("%v %v", m, err)
	}
}
