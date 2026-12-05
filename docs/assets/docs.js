const sections = [
  {
    title: '开始使用',
    items: [
      ['index.html', '项目概览'],
      ['quick-start.html', '快速安装'],
      ['features.html', '功能一览']
    ]
  },
  {
    title: '配置与服务',
    items: [
      ['dns.html', 'DNS 与 HTTPS'],
      ['telegram.html', 'Telegram 与 AI'],
      ['backup.html', '备份与恢复'],
      ['migration.html', 'Cloudflare 迁移']
    ]
  },
  {
    title: '安全与排障',
    items: [
      ['security.html', '安全设计'],
      ['faq.html', '常见问题']
    ]
  }
];

function renderNavigation() {
  const current = location.pathname.split('/').pop() || 'index.html';
  for (const host of document.querySelectorAll('[data-docs-nav]')) {
    const fragment = document.createDocumentFragment();
    for (const section of sections) {
      const wrap = document.createElement('section');
      wrap.className = 'nav-section';
      const title = document.createElement('h2');
      title.textContent = section.title;
      wrap.append(title);
      for (const [href, label] of section.items) {
        const link = document.createElement('a');
        link.href = href;
        link.textContent = label;
        if (href === current) {
          link.className = 'active';
          link.setAttribute('aria-current', 'page');
        }
        wrap.append(link);
      }
      fragment.append(wrap);
    }
    host.append(fragment);
  }
}

function setupMenu() {
  const toggle = document.querySelector('[data-menu-toggle]');
  const sidebar = document.querySelector('.sidebar');
  if (!toggle || !sidebar) return;
  toggle.addEventListener('click', () => {
    const open = document.body.classList.toggle('nav-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  sidebar.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      document.body.classList.remove('nav-open');
      toggle.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      document.body.classList.remove('nav-open');
      toggle.setAttribute('aria-expanded', 'false');
    }
  });
}

function setupCodeCopy() {
  for (const pre of document.querySelectorAll('pre')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code';
    button.textContent = '复制';
    button.setAttribute('aria-label', '复制此代码块');
    Object.assign(button.style, {
      position: 'absolute', right: '10px', top: '9px', padding: '4px 8px',
      border: '1px solid rgba(255,255,255,.28)', borderRadius: '6px',
      color: '#dceafa', background: 'rgba(255,255,255,.08)', cursor: 'pointer', fontSize: '11px'
    });
    button.addEventListener('click', async () => {
      const text = pre.querySelector('code')?.innerText || pre.innerText;
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = '已复制';
      } catch {
        button.textContent = '请手动复制';
      }
      setTimeout(() => { button.textContent = '复制'; }, 1600);
    });
    pre.append(button);
  }
}

renderNavigation();
setupMenu();
setupCodeCopy();
