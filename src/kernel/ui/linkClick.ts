export type MousePress = Pick<MouseEvent, "button" | "ctrlKey" | "metaKey" | "clientX" | "clientY">;
export type LinkAction = "open" | "menu";

export const maximumClickMovementPx = 3;
const leftButton = 0;

export class LinkClickDetector {
  private press: MousePress | undefined;

  constructor(private readonly isMac: boolean) {}

  pressed({ button, ctrlKey, metaKey, clientX, clientY }: MousePress): void {
    this.press = { button, ctrlKey, metaKey, clientX, clientY };
  }

  actionFor(release: MousePress): LinkAction | undefined {
    const { press } = this;
    if (press === undefined || !this.isLeft(press) || !this.isLeft(release)) return undefined;
    const movement = Math.hypot(release.clientX - press.clientX, release.clientY - press.clientY);
    if (movement > maximumClickMovementPx) return undefined;
    return this.hasOpenModifier(press) && this.hasOpenModifier(release) ? "open" : "menu";
  }

  private isLeft({ button, ctrlKey }: MousePress): boolean {
    const opensContextMenu = this.isMac && ctrlKey;
    return button === leftButton && !opensContextMenu;
  }

  private hasOpenModifier({ ctrlKey, metaKey }: MousePress): boolean {
    return this.isMac ? metaKey : ctrlKey;
  }
}
