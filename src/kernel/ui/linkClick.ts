export type MousePress = Pick<MouseEvent, "button" | "ctrlKey" | "clientX" | "clientY">;

export const maximumClickMovementPx = 3;
const leftButton = 0;

export class LinkClickDetector {
  private press: MousePress | undefined;

  constructor(private readonly isMac: boolean) {}

  pressed({ button, ctrlKey, clientX, clientY }: MousePress): void {
    this.press = { button, ctrlKey, clientX, clientY };
  }

  isPlainLeftClick(release: MousePress): boolean {
    const { press } = this;
    if (press === undefined || !this.isPlainLeft(press) || !this.isPlainLeft(release)) return false;
    return Math.hypot(release.clientX - press.clientX, release.clientY - press.clientY) <= maximumClickMovementPx;
  }

  private isPlainLeft({ button, ctrlKey }: MousePress): boolean {
    const opensContextMenu = this.isMac && ctrlKey;
    return button === leftButton && !opensContextMenu;
  }
}
