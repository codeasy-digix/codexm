import React, { useEffect, useState } from "react";
import { Meteor } from "meteor/meteor";
import type { HostUsage as Usage } from "../contracts/host-usage";

let receiveUsage: ((usage: Usage | null) => void) | undefined;
(Meteor as any).connection.registerStoreClient("codexm_host_usage", {
  update(message: { id: string; msg: string; fields?: { values?: Usage } }) {
    if (message.id !== "local") return;
    if (message.msg === "removed") receiveUsage?.(null);
    else if (message.fields?.values) receiveUsage?.(message.fields.values);
  },
  saveOriginals() {},
  retrieveOriginals() { return new Map(); },
});

const percent = (value?: number | null) => value == null ? "—" : `${value}%`;
export function HostUsage({ online }: { online: boolean }) {
  const [usage, setUsage] = useState<Usage | null>(null);
  useEffect(() => {
    if (!online) return;
    receiveUsage = setUsage;
    const subscription = Meteor.subscribe("codexm.hostUsage", { onStop: () => {
      if (receiveUsage === setUsage) setUsage(null);
    } });
    return () => {
      if (receiveUsage === setUsage) receiveUsage = undefined;
      subscription.stop();
    };
  }, [online]);
  if (!usage) return null;
  return <span className="host-usage" title="이 Mac의 CPU / 메모리 사용률">
    CodexM ({percent(online ? usage.cpu : null)}/{percent(online ? usage.memory : null)})
  </span>;
}
