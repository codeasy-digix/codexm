package nativecli

import (
	"encoding/json"
	"strconv"
)

// Native history and live notifications can carry the same lifecycle times
// on the item itself or on the entry that contains it.
type webMessageTimes struct {
	StartedAtMS   int64 `json:"startedAtMs,omitempty"`
	CompletedAtMS int64 `json:"completedAtMs,omitempty"`
}

func (times webMessageTimes) withFallback(other webMessageTimes) webMessageTimes {
	if times.StartedAtMS == 0 {
		times.StartedAtMS = other.StartedAtMS
	}
	if times.CompletedAtMS == 0 {
		times.CompletedAtMS = other.CompletedAtMS
	}
	return times
}

func projectWebMessageTimes(raw json.RawMessage, item, entry webMessageTimes) json.RawMessage {
	times := item.withFallback(entry)
	if times == item {
		return raw
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return raw
	}
	if times.StartedAtMS != item.StartedAtMS {
		fields["startedAtMs"] = strconv.AppendInt(nil, times.StartedAtMS, 10)
	}
	if times.CompletedAtMS != item.CompletedAtMS {
		fields["completedAtMs"] = strconv.AppendInt(nil, times.CompletedAtMS, 10)
	}
	result, err := json.Marshal(fields)
	if err != nil {
		return raw
	}
	return result
}
