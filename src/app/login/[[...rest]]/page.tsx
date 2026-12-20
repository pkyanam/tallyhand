/**
 * /login — auth entry point (server component).
 *
 * This is an optional catch-all ([[...rest]]) so Clerk's <SignIn>/<SignUp>
 * handle their own sub-paths here: /login/sso-callback (OAuth return),
 * /login/factor-one (MFA), etc. Without the catch-all, Google sign-in
 * bounces to /login/sso-callback and Next.js returns a 404.
 *
 * Renders per TALLY_AUTH:
 * - clerk   → Clerk's hosted SignIn component (?mode=sign-up → SignUp).
 * - builtin → email magic-link form (no password to remember).
 * - none    → explains auth is disabled (single-user local mode).
 */
import { redirect } from "next/navigation";
import { safeLocalNext } from "../oauth/continue/validation";
import { effectiveAuth } from "@/lib/mode";
import { BuiltinLoginForm } from "../builtin-login-form";

export default async function LoginPage({
  searchParams,
  params,
}: {
  searchParams: Promise<{ next?: string; mode?: string; iss?: string; login_hint?: string }>;
  params?: Promise<{ rest?: string[] }>;
}) {
  const auth = effectiveAuth();
  const { next, mode, iss, login_hint } = await searchParams;
  const rest = params ? (await params).rest : undefined;
  // A catalog login hint starts the configured provider flow; it grants no identity or access.
  if (auth === "clerk" && process.env.AGENTID_CLIENT_ID && !rest?.length &&
      iss === "https://auth.agentid.com" && typeof login_hint === "string" && login_hint.trim()) {
    redirect(`/login/agentid?next=${encodeURIComponent(safeLocalNext(next ?? "/dashboard"))}`);
  }

  if (auth === "clerk") {
    // ?mode=sign-up renders the registration form; default is sign-in.
    // Clerk's <SignIn> also links to sign-up on its own.
    const { ClerkLogin } = await import("../clerk-login");
    return <ClerkLogin mode={mode} redirectUrlComplete={safeLocalNext(next ?? "/dashboard")} agentIdEnabled={Boolean(process.env.AGENTID_CLIENT_ID)} />;
  }

  if (auth === "builtin") {
    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <BuiltinLoginForm />
      </main>
    );
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-md text-center space-y-3">
        <h1 className="text-2xl font-semibold">No login needed</h1>
        <p className="text-sm text-muted-foreground">
          Tallyhand is running in single-user local mode (TALLY_AUTH=none). Just open the
          app — there are no accounts here.
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- full page load on purpose: leaves the login tree cleanly */}
        <a href="/" className="text-sm underline underline-offset-4">
          Go to the dashboard
        </a>
      </div>
    </main>
  );
}
