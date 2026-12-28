import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { lazyPanel } from "~/lib/lazyPanel";

export const PreviewImage = lazyPanel(
  () => import("./PreviewImageContent"),
  <FileSurfaceLoading />,
);
