import { SiteNavigation } from "../site-navigation";

export default function NotFound() {
  return (
    <>
      <SiteNavigation route="not-found" />
      <main className="eps-message">
        <h1>Pagina nu este disponibilă</h1>
        <a href="/evenimente/">Vezi evenimentele</a>
      </main>
    </>
  );
}
