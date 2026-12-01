import type { Metadata } from "next";
import { SiteNavigation } from "../../site-navigation";
import { Organizer } from "../../organizer";
import "../operator/operator.css";
import "./organizer.css";

export const metadata: Metadata = { title: "EPS · Portal organizator", robots: { index: false, follow: false } };

export default function OrganizerPage() {
  return <><SiteNavigation route="operator" /><Organizer /></>;
}
