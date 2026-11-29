import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { artboards, type RouteName } from "../../generated/routes";
import { AccessPage } from "../../access";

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
  const { page } = await getPage(props);
  return { title: page.title };
}

export default async function Page(props: PageParams) {
  const { page, name } = await getPage(props);
  if (!page.desktop) return <AccessPage resource={name === "order-access" ? "order" : "ticket"} />;
  const { Desktop, Mobile, styles, fonts } = page.desktop;
  return (
    <>
      {fonts.map((href) => <link key={href} rel="stylesheet" href={href} />)}
      <style>{styles}</style>
      <Desktop className={Mobile ? "eps-desktop" : undefined} route={name} />
      {Mobile && <Mobile className="eps-mobile" route={name} />}
    </>
  );
}
