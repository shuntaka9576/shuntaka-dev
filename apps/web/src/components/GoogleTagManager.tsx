import Script from 'next/script';
import { ADMIN_PATH_GUARD_JS } from '@/lib/admin/paths';
import { GTM_ID, isGtmEnabled } from '@/lib/gtm';

// /admin (管理画面) では読み込まない。記事の下書きや materials を解析のサービスに送らないため。
// ルートの layout は全ページで共通なので、パスの判定はブラウザで実際の URL を見て行う

export function GoogleTagManager() {
  if (!isGtmEnabled()) {
    return null;
  }

  return (
    <Script
      id="gtm-script"
      strategy="afterInteractive"
      dangerouslySetInnerHTML={{
        __html: `
          (function(w,d,s,l,i){${ADMIN_PATH_GUARD_JS}w[l]=w[l]||[];w[l].push({'gtm.start':
          new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
          j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
          'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
          })(window,document,'script','dataLayer','${GTM_ID}');
        `,
      }}
    />
  );
}
