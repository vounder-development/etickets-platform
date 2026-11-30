import { Component, createElement as h, Fragment } from "react";
import styleToJS from "style-to-js";
import { originalLink } from "./routes.mjs";
import { artboardMount, artboardProps, artboardValues, connected, desktopLayout, pageState } from "./flows.mjs";

export class DCLogic extends Component {
  constructor(props) {
    super(props);
    this.state = {};
  }
}

export function fragment(...children) {
  return h(Fragment, null, ...children);
}

export function style(value) {
  return typeof value === "string" ? styleToJS(value, { reactCompat: true }) : value;
}

export function element(board, tag, sourceProps, scope, ...children) {
  const props = { ...sourceProps };
  if (typeof props.href === "string") props.href = originalLink(props.href);
  if (typeof props.src === "string" && props.src.startsWith("./assets/")) {
    props.src = props.src.slice(1);
  }
  if (props["data-eps-frame"]) {
    props.ref = (frame) => { board.frame = frame; };
    props.className = [props.className, "eps-frame"].filter(Boolean).join(" ");
    delete props["data-eps-frame"];
  }

  const result = connected ? artboardProps(board, tag, props, scope, children) : { props, children };
  if (!result) return null;
  return h(result.tag ?? tag, result.props, ...result.children);
}

export function defineArtboard(Design, name, defaults, view) {
  class Artboard extends Design {
    static defaultProps = defaults;
    artboardName = name;
    resources = {};
    abort = new AbortController();

    constructor(props) {
      super({ ...defaults, ...props });
      if (typeof this.state.now === "number") this.state = { ...this.state, now: 0 };
    }

    updateResources(values) {
      this.resources = { ...this.resources, ...values };
      if (!this.abort.signal.aborted) this.forceUpdate();
    }

    componentDidMount() {
      this.abort = new AbortController();
      if (typeof this.state.now === "number") this.setState({ now: Date.now() });
      if (!connected || !["queue", "payment-confirmed"].includes(this.props.route)) super.componentDidMount?.();
      if (connected) artboardMount(this);
    }

    componentWillUnmount() {
      this.abort.abort();
      super.componentWillUnmount?.();
    }

    render() {
      const state = connected ? pageState(this) : null;
      const values = this.renderVals?.() ?? {};
      const content = state?.block
        ? h("main", { className: state.accountAccess ? "eps-message eps-account-access" : "eps-message" },
            state.accountAccess && h("div", { className: "eps-account-access-icon", "aria-hidden": true },
              h("svg", { width: 28, height: 28, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.65 },
                h("path", { d: "M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z", strokeLinejoin: "round" }))),
            state.heading && h("h1", null, state.heading),
            h("p", { role: state.error ? "alert" : "status" }, state.message),
            state.href && h("a", { href: state.href }, state.action),
            state.secondaryHref && h("p", { className: state.accountAccess ? "eps-account-access-secondary" : undefined },
              h("a", { href: state.secondaryHref }, state.secondaryAction)),
            state.recoveryHref && h("p", null, h("a", { href: state.recoveryHref }, "Găsește comanda sau biletul")))
        : fragment(
            state?.message && h("p", { role: "alert", className: "eps-message eps-feedback" }, state.message),
            view(this, connected ? artboardValues(this, values) : values),
          );
      const account = connected && this.artboardName === "V2-Cont" ? "eps-account" : undefined;
      return h("div", {
        className: ["eps-artboard", this.props.className, account].filter(Boolean).join(" "),
        "data-eps-desktop-layout": desktopLayout(this),
      }, content);
    }
  }

  /** @param {{ route: string, className?: string }} props */
  return function ArtboardView(props) {
    return h(Artboard, props);
  };
}
