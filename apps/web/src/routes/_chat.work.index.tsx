import { createFileRoute } from "@tanstack/react-router";

import { WorkHomePage } from "../components/work/WorkHomePage";

export const Route = createFileRoute("/_chat/work/")({
  validateSearch: (search: Record<string, unknown>): { readonly view?: "live" | "monitor" } =>
    search.view === "live" || search.view === "monitor" ? { view: search.view } : {},
  component: WorkHomePage,
});
