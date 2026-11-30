import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { artboards, type RouteName } from "../../generated/routes";
import { AccessPage } from "../../access";
import { SiteNavigation } from "../../site-navigation";

type PageParams = { params: Promise<{ path?: string[] }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(artboards).map((name) => ({ path: name ? [name] : [] }));
}

async function getPage({ params }: PageParams) {
  const name = (await params).path?.join("/") ?? "";
  if (!Object.hasOwn(artboards, name)) notFound();
  return { page: artboards[name as RouteName], name };
}

export async function generateMetadata(props: PageParams): Promise<Metadata> {
  const { page, name } = await getPage(props);
  return {
    title: page.title,
    // WebKit uses the document's policy to send the site's origin to the YouTube iframe.
    ...(name === "event" ? { referrer: "strict-origin-when-cross-origin" } : {}),
  };
}

export default async function Page(props: PageParams) {
  const { page, name } = await getPage(props);
  const sharedNavigation = process.env.NEXT_PUBLIC_EPS_ARTBOARD_PREVIEW !== "1" &&
    process.env.EPS_DESIGN !== "poster";
  const navigation = sharedNavigation && <SiteNavigation route={name} />;
  if (!page.desktop) return <>{navigation}<AccessPage resource={name === "order-access" ? "order" : "ticket"} /></>;
  const { Desktop, Mobile, styles, fonts } = page.desktop;
  return (
    <>
      {fonts.map((href) => <link key={href} rel="stylesheet" href={href} />)}
      <style>{styles}</style>
      {navigation}
      <Desktop className={Mobile ? "eps-desktop" : undefined} route={name} />
      {Mobile && <Mobile className="eps-mobile" route={name} />}
    </>
  );
}
