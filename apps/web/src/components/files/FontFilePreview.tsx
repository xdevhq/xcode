import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { lazyPanel } from "~/lib/lazyPanel";

const FontViewer = lazyPanel(() => import("./FontViewer"), <FileSurfaceLoading />);

export function FontFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly onLoad?: () => void;
}) {
  return <FontViewer key={props.src} {...props} />;
}
