// Optional shared-secret gate. Set APP_TOKEN before you expose the app (tunnel, deploy):
// open /?token=<APP_TOKEN> once and a cookie keeps you in. Webhooks stay open; they verify signatures.
import { NextResponse, type NextRequest } from "next/server";

export function proxy(req: NextRequest) {
  const token = process.env.APP_TOKEN;
  const path = req.nextUrl.pathname;
  // Through the public tunnel only the sandbox application portal is reachable. The dashboard, the agent's
  // controls and the user's profile stay on this machine.
  const host = (req.headers.get("host") ?? "").split(":")[0];
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (!local && !path.startsWith("/portal") && !path.startsWith("/api/portal") && !path.startsWith("/api/photon/")) return new NextResponse("Not found", { status: 404 });
  if (!token || path.startsWith("/api/photon/") || path.startsWith("/api/primitive/")) return NextResponse.next();
  if (req.nextUrl.searchParams.get("token") === token) {
    const res = NextResponse.redirect(new URL(path, req.url));
    res.cookies.set("app_token", token, { httpOnly: true, sameSite: "lax", secure: req.nextUrl.protocol === "https:" });
    return res;
  }
  if (req.cookies.get("app_token")?.value === token) return NextResponse.next();
  return new NextResponse("Unauthorized. Open /?token=<APP_TOKEN> once.", { status: 401 });
}

export const config = { matcher: ["/((?!_next/|favicon.ico).*)"] };
