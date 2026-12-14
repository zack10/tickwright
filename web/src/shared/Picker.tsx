import { ComponentProps } from "react";
import { Icon } from "./Icon";

/** A filter's drop-down with its icon inside it; a `select` cannot hold one itself. */
export const Picker = ({ icon, ...select }: ComponentProps<"select"> & { icon: ComponentProps<typeof Icon>["name"] }) => (
  <label className="picker">
    <Icon name={icon} size={15} />
    <select {...select} />
    <Icon name="chevron" size={15} />
  </label>
);
