import type { Metadata } from "next";
import { SiteNavigation } from "../../../site-navigation";
import { AdmissionOperator } from "../../../admission-operator";
import "../operator.css";

export const metadata: Metadata = { title: "EPS · Admitere la vânzare", robots: { index: false, follow: false } };

export default function AdmissionOperatorPage() {
  return <><SiteNavigation route="operator" /><AdmissionOperator /></>;
}
