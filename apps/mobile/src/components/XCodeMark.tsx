import { Image } from "expo-image";

const mark = require("../../../../assets/prod/xcode-mark.png");

export function XCodeMark({ height }: { readonly height: number }) {
  return (
    <Image
      source={mark}
      accessibilityIgnoresInvertColors
      style={{ height, width: height * (480 / 352) }}
    />
  );
}
