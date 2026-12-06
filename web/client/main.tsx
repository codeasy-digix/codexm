import "./notification-route";
import React from "react";
import { createRoot } from "react-dom/client";
import { Meteor } from "meteor/meteor";
import { App } from "../imports/ui/App";
import { useAccess } from "./data";

function AuthenticatedApp() {
  const { principal } = useAccess();
  return <App key={principal} />;
}

Meteor.startup(() =>
  createRoot(document.getElementById("root")!).render(<AuthenticatedApp />),
);
