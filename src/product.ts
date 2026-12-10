import type { MobileProductAdapter } from "@takosjp/mobile-kit";

export const productAdapter: MobileProductAdapter = {
  product: "yurume",
  discoveryProduct: "yurucommu",
  appName: "Yurumeet",
  // Reads inside Japanese status sentences, so the noun is Japanese too.
  hostNoun: "Yurucommu family サーバー",
  hostCenterLabel: "Takosumi",
  hostCenterUrl: "https://app.takosumi.com/install",
  hostCenterProduct: "yurumeet",
  hostCenterSource: {
    git: "https://github.com/takos-inc/yurumeet.git",
    path: "deploy/takoform-edge-v1",
  },
  directDeployLabel: "Cloudflare",
  directDeployUrl:
    "https://deploy.workers.cloudflare.com/?url=https://github.com/takos-inc/yurumeet",
  directDeployDescription: "Cloudflareへ直接デプロイして接続する",
  // `yurumeet` is here because the Host Center return deep link echoes back the
  // catalog key we hand it in `hostCenterProduct`, not this app's client key.
  acceptedConnectProducts: ["yurume", "yurucommu", "yurumeet"],
  urlPlaceholder: "https://your-yurumeet.example",
  primaryActionLabel: "つなぐ",
  // Yurumeet brand red, kept equal to the accent declared in
  // `yurumeet/src/styles.css`.
  accentColor: "#ff3b3b",
  mobileScheme: "yurume",
  // A link for another saved server shows it and waits for the user to
  // switch; it never changes the account in use by itself.
  confirmRouteAccountSwitch: true,
  // The family host exchanges the OIDC result for its own session. This
  // client neither receives nor stores a provider refresh token.
  oidcScopes: ["openid", "profile", "email"],
  // Fail closed before sign-in when a generic Yurucommu-family host cannot
  // provide the talk API this shell is built around.
  requiredHostCapabilities: ["client.yurume.messages.v1"],
};
