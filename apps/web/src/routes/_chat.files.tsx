import { createFileRoute } from "@tanstack/react-router";

import { FilesPage } from "../components/filesPage/FilesPage";

export const Route = createFileRoute("/_chat/files")({
  component: FilesPage,
});
