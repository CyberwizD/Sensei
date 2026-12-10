package main

import (
	"strings"
	"testing"
)

func TestBuildReplyUsesSourcePreservingSelectionForVerbatim(t *testing.T) {
	req := &turnRequest{
		Utterance: "Read that out loud word for word",
		Context: contextPayload{
			Selection:         "line one line two",
			SelectionVerbatim: "line one\n  line two",
		},
	}

	got := buildReply(req)
	want := "line one\n  line two"
	if got != want {
		t.Fatalf("buildReply() = %q, want %q", got, want)
	}
}

func TestBuildReplyExplainsFromNormalizedSelection(t *testing.T) {
	req := &turnRequest{
		Utterance: "Explain this",
		Context: contextPayload{
			Selection:         "normalized selection",
			SelectionVerbatim: "source-preserving selection",
		},
	}

	got := buildReply(req)
	if !strings.Contains(got, "normalized selection") {
		t.Fatalf("buildReply() = %q, want normalized selection", got)
	}
}

func TestChunkTextPreservesExactReply(t *testing.T) {
	want := "Line one\n  Line two — café"
	chunks := chunkText(want, 5)
	got := strings.Join(chunks, "")
	if got != want {
		t.Fatalf("joined chunks = %q, want %q", got, want)
	}
}
