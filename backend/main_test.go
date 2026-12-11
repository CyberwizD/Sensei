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

func TestBuildReplyUsesFocusedPassageWhenNothingIsSelected(t *testing.T) {
	req := &turnRequest{
		Utterance: "Explain this paragraph",
		Context: contextPayload{
			FocusedText:     "the centered paragraph",
			FocusedVerbatim: "the centered\nparagraph",
			VisibleText:     "unrelated text above and below",
		},
	}

	got := buildReply(req)
	if !strings.Contains(got, "Focusing on the passage in view: the centered paragraph") {
		t.Fatalf("buildReply() = %q, want focused passage", got)
	}
}

func TestBuildReplyReadsFocusedPassageVerbatim(t *testing.T) {
	req := &turnRequest{
		Utterance: "Read that paragraph out loud word for word",
		Context: contextPayload{
			FocusedText:     "the centered paragraph",
			FocusedVerbatim: "the centered\n  paragraph",
		},
	}

	got := buildReply(req)
	want := "the centered\n  paragraph"
	if got != want {
		t.Fatalf("buildReply() = %q, want %q", got, want)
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

func TestDailyBudgetAllowsOnlyConfiguredModelTurns(t *testing.T) {
	key := "test-daily-budget-unique"
	if !allowDailyRequest(key, 2) || !allowDailyRequest(key, 2) {
		t.Fatal("daily budget rejected an allowed turn")
	}
	if allowDailyRequest(key, 2) {
		t.Fatal("daily budget allowed a turn above the limit")
	}
}
