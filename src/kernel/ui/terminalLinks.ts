import type { IBufferRange, IDisposable, ILinkHandler, Terminal } from "@xterm/xterm";
import { parseHttpUrl } from "../platform/openUrl";
import type { LinkAction } from "./linkClick";
import { linkDestination, type LinkDestination } from "./linkDestination";

const hyperlinkOsc = 8;

export interface HoveredLink {
  uri: string;
  destination: LinkDestination;
  range: IBufferRange;
}

export interface LinkTerminal extends Pick<Terminal, "buffer" | "onRender"> {
  parser: Pick<Terminal["parser"], "registerOscHandler">;
  options: { linkHandler?: ILinkHandler | null };
}

interface TerminalLinksOptions {
  terminal: LinkTerminal;
  actionFor: (event: MouseEvent) => LinkAction | undefined;
  open: (uri: string) => void;
  openMenu: (event: MouseEvent, uri: string) => void;
  onHover: (link: HoveredLink | undefined) => void;
}

interface View {
  screen: "normal" | "alternate";
  top: number;
}

export class TerminalLinks {
  private readonly terminal: LinkTerminal;
  private readonly open: (uri: string) => void;
  private readonly onHover: (link: HoveredLink | undefined) => void;
  private readonly subscriptions: IDisposable[];
  private hovered: HoveredLink | undefined;
  private hoveredView: View | undefined;
  private displayed = false;
  private uriShownAtPress: string | undefined;
  private linkInProgress = false;

  constructor({ terminal, actionFor, open, openMenu, onHover }: TerminalLinksOptions) {
    this.terminal = terminal;
    this.open = open;
    this.onHover = onHover;
    terminal.options.linkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, uri, range) => {
        if (parseHttpUrl(uri) === undefined) return;
        const action = actionFor(event);
        if (action === "open") this.openIfDisplayed(uri, range);
        else if (action === "menu") openMenu(event, uri);
      },
      hover: (_event, uri, range) => this.show(uri, range),
      leave: () => this.dismiss(),
    };
    this.subscriptions = [
      terminal.onRender(() => this.dismissIfViewMoved()),
      terminal.parser.registerOscHandler(hyperlinkOsc, (data) => this.dropsBlockedLink(data)),
    ];
  }

  destinationDisplayed(displayed: boolean): void {
    this.displayed = displayed;
  }

  pressStarted(): void {
    this.uriShownAtPress = this.displayed ? this.hovered?.uri : undefined;
  }

  dismiss(): void {
    if (this.hovered === undefined) return;
    this.hovered = undefined;
    this.hoveredView = undefined;
    this.displayed = false;
    this.onHover(undefined);
  }

  dispose(): void {
    this.dismiss();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.terminal.options.linkHandler = null;
  }

  private openIfDisplayed(uri: string, range: IBufferRange): void {
    if (this.hovered?.uri === uri && this.uriShownAtPress === uri) this.open(uri);
    else this.show(uri, range);
  }

  private show(uri: string, range: IBufferRange): void {
    const destination = linkDestination(uri);
    if (destination === undefined) {
      this.dismiss();
      return;
    }
    this.hovered = { uri, destination, range };
    this.hoveredView = this.currentView();
    this.displayed = false;
    this.onHover(this.hovered);
  }

  private dismissIfViewMoved(): void {
    if (this.hoveredView === undefined) return;
    const { screen, top } = this.currentView();
    if (screen !== this.hoveredView.screen || top !== this.hoveredView.top) this.dismiss();
  }

  private currentView(): View {
    const { type, viewportY } = this.terminal.buffer.active;
    return { screen: type, top: viewportY };
  }

  private dropsBlockedLink(data: string): boolean {
    const separator = data.indexOf(";");
    if (separator === -1) return false;
    const uri = data.slice(separator + 1);
    if (uri === "") {
      const closesLink = data.slice(0, separator).trim() === "";
      if (closesLink) this.linkInProgress = false;
      return false;
    }
    if (linkDestination(uri) === undefined) return !this.linkInProgress;
    this.linkInProgress = true;
    return false;
  }
}
