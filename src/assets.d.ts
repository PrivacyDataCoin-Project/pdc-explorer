declare module "*.svg" {
  import type { FC, SVGProps } from "react";

  const Component: FC<SVGProps<SVGSVGElement>>;
  export default Component;
}

declare module "*.module.scss" {
  const classes: { readonly [key: string]: string };
  export default classes;
}
