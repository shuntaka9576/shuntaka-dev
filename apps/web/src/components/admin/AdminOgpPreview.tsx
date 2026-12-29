import type { AdminArticleDetail } from '@/lib/admin/articles';
import { SITE_URL } from '@/lib/constants';
import { chooseOgp, type OgpImageSource } from '@/lib/ogp';

const SOURCE_LABELS: Record<OgpImageSource, string> = {
  auto: '記事名入りの自動生成（Cloudinary の署名付き URL）',
  thumbnail: 'frontmatter の thumbnail',
  site: 'サイト共通の正方形の画像（small_ogp: true）',
};

const DOMAIN = new URL(SITE_URL).hostname;

type Ogp = Pick<
  AdminArticleDetail,
  'title' | 'description' | 'thumbnail' | 'smallOgp' | 'ogpUrl' | 'status'
>;

function Card({ article, image, small }: { article: Ogp; image: string; small: boolean }) {
  if (small) {
    return (
      <div className="admin-card-small">
        <div className="admin-thumb">
          <img src={image} alt="" />
        </div>
        <div className="admin-card-text">
          <span className="admin-card-domain-text">{DOMAIN}</span>
          <span className="admin-card-title">{article.title}</span>
          <span className="admin-card-desc">{article.description}</span>
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="admin-card-large">
        <img src={image} alt="" />
        <span className="admin-card-domain">{DOMAIN}</span>
      </div>
      <span className="admin-card-from">From {DOMAIN}</span>
    </>
  );
}

// OGP のプレビュー。X のカードを PC と mobile の幅で並べる。画像とカードの大きさは記事ページと同じ決まり（lib/ogp.ts）。
// カードの枠はまねで、文字の切り方などの細部は X と違う
export function AdminOgpPreview({ article }: { article: Ogp }) {
  const og = chooseOgp(article);
  // thumbnail は /images/... の相対パスで書くので、絶対 URL にして出す（記事ページの JSON-LD と同じ）。
  // 下書きの frontmatter が URL として読めなければ、そのまま出す（画像が出ないだけにする）
  const image = URL.canParse(og.image, SITE_URL)
    ? new URL(og.image, SITE_URL).toString()
    : og.image;
  const small = og.card === 'summary';
  return (
    <div className="admin-ogp">
      {article.status !== 'published' && (
        <p className="admin-muted">下書き。公開すると、この見た目になる。</p>
      )}
      <div className="admin-devices">
        {(
          [
            ['pc', 'PC'],
            ['mobile', 'mobile'],
          ] as const
        ).map(([kind, label]) => (
          <div key={kind} className="admin-device" data-device={kind}>
            <span className="admin-muted">{label}</span>
            <div className="admin-post">
              <span className="admin-post-avatar" aria-hidden="true" />
              <div className="admin-post-body">
                <span className="admin-post-name">
                  <b>shuntaka</b>
                </span>
                <span>記事を書いた</span>
                <Card article={article} image={image} small={small} />
              </div>
            </div>
          </div>
        ))}
      </div>
      <table className="admin-table admin-meta">
        <tbody>
          <tr>
            <th scope="row">twitter:card</th>
            <td>{og.card}</td>
          </tr>
          <tr>
            <th scope="row">og:image</th>
            <td>
              {SOURCE_LABELS[og.source]}
              {og.source === 'thumbnail' && (
                <div className="admin-mono admin-muted">{og.image}</div>
              )}
            </td>
          </tr>
          <tr>
            <th scope="row">og:title</th>
            <td>{article.title}</td>
          </tr>
          <tr>
            <th scope="row">og:description</th>
            <td>{article.description}</td>
          </tr>
        </tbody>
      </table>
      <p className="admin-muted">
        X はカードを自分でキャッシュするので、公開後に画像を変えても X の表示はすぐには変わらない。
      </p>
    </div>
  );
}
