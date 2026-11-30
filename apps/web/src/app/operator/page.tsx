import type { Metadata } from "next";
import { SiteNavigation } from "../../site-navigation";
import { GateOperator } from "../../gate-operator";
import "./operator.css";

export const metadata: Metadata = { title: "EPS · Scanare bilete", robots: { index: false, follow: false } };

export default function OperatorPage() {
  return <><SiteNavigation route="operator" /><GateOperator /></>;
}
