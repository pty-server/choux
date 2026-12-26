import type { IDisposable, IMarker } from "@xterm/xterm";

class RowMarker implements IMarker {
  previous: RowMarker | undefined;

  constructor(
    readonly row: number,
    private readonly marker: IMarker,
  ) {}

  get id(): number {
    return this.marker.id;
  }

  get isDisposed(): boolean {
    return this.marker.isDisposed;
  }

  get onDispose(): IMarker["onDispose"] {
    return this.marker.onDispose;
  }

  get line(): number {
    if (!this.marker.isDisposed) return this.marker.line;
    while (this.previous?.isDisposed) this.previous = this.previous.previous;
    return this.previous?.line ?? -1;
  }

  dispose(): void {}

  release(): void {
    this.marker.dispose();
  }
}

export class RowMarkers implements IDisposable {
  private readonly markers: RowMarker[] = [];

  constructor(private readonly register: (row: number) => IMarker) {}

  at(row: number): IMarker {
    let previousIndex = this.markers.length - 1;
    while (previousIndex >= 0 && this.markers[previousIndex].row > row) previousIndex--;
    const previous: RowMarker | undefined = this.markers[previousIndex];
    if (previous?.row === row) return previous;
    const added = new RowMarker(row, this.register(row));
    added.previous = previous;
    const following: RowMarker | undefined = this.markers[previousIndex + 1];
    if (following !== undefined) following.previous = added;
    this.markers.splice(previousIndex + 1, 0, added);
    return added;
  }

  dispose(): void {
    for (const marker of this.markers) marker.release();
    this.markers.length = 0;
  }
}
