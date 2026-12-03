import type { ComponentProps } from "react";
import markUrl from "../../../../assets/prod/xcode-mark.png";
import { cn } from "../lib/utils";

export function XCodeMark({ className, ...props }: Omit<ComponentProps<"img">, "src">) {
  return <img alt="" {...props} src={markUrl} className={cn("object-contain", className)} />;
}
