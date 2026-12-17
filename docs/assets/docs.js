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
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'nav-dismiss';
  dismiss.tabIndex = -1;
  dismiss.setAttribute('aria-label', '收起文档导航');
  document.body.append(dismiss);
  function close({ focus = false } = {}) {
    document.body.classList.remove('nav-open');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', '打开文档导航');
    if (focus) toggle.focus();
  }
  toggle.addEventListener('click', () => {
    if (document.body.classList.contains('nav-open')) return close();
    document.body.classList.add('nav-open');
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', '关闭文档导航');
    // Flush the hidden drawer's new visibility before moving keyboard focus.
    sidebar.getBoundingClientRect();
    sidebar.querySelector('[aria-current="page"]')?.focus();
  });
  dismiss.addEventListener('click', () => close({ focus: true }));
  sidebar.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      close();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (document.body.classList.contains('nav-open')) close({ focus: true });
    } else if (event.key === 'Tab' && document.body.classList.contains('nav-open')) {
      const links = [...sidebar.querySelectorAll('a[href]')];
      if (!links.length) return;
      if (event.shiftKey && (document.activeElement === links[0] || document.activeElement === toggle)) {
        event.preventDefault(); links.at(-1).focus();
      } else if (!event.shiftKey && document.activeElement === links.at(-1)) {
        event.preventDefault(); toggle.focus();
      } else if (!event.shiftKey && document.activeElement === toggle) {
        event.preventDefault(); links[0].focus();
      }
    }
  });
  window.matchMedia('(min-width: 1001px)').addEventListener('change', event => { if (event.matches) close(); });
}

function setupTheme() {
  const button = document.querySelector('[data-theme-toggle]');
  if (!button) return;
  const moon = '<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.462.402.805a6.25 6.25 0 0 0 8.268 8.268c.344-.215.825-.004.803.399"/>';
  const sun = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/>';
  const apply = theme => {
    document.documentElement.dataset.theme = theme;
    const label = theme === 'dark' ? '切换浅色主题' : '切换深色主题';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.querySelector('[data-theme-label]').textContent = label;
    button.querySelector('svg').innerHTML = theme === 'dark' ? sun : moon;
  };
  apply(document.documentElement.dataset.theme || 'light');
  button.addEventListener('click', () => {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    apply(theme);
    try { localStorage.setItem('tm_theme', theme); } catch {}
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
    let saved;
    try { saved = localStorage.getItem('tm_theme'); } catch {}
    if (!['light', 'dark'].includes(saved)) apply(event.matches ? 'dark' : 'light');
  });
  window.addEventListener('storage', event => {
    if (event.key === 'tm_theme' && ['light', 'dark'].includes(event.newValue)) apply(event.newValue);
  });
}

function setupOutline() {
  const host = document.querySelector('[data-docs-nav]');
  const headings = [...document.querySelectorAll('.doc-content > h2')];
  if (!host || !headings.length) return;
  const section = document.createElement('section');
  section.className = 'nav-section page-outline';
  const title = document.createElement('h2');
  title.textContent = '本页目录';
  section.append(title);
  headings.forEach((heading, index) => {
    if (!heading.id) {
      let id = 'section-' + (index + 1);
      while (document.getElementById(id)) id += '-doc';
      heading.id = id;
    }
    const link = document.createElement('a');
    link.href = '#' + encodeURIComponent(heading.id);
    link.textContent = heading.textContent;
    link.dataset.outlineTarget = heading.id;
    section.append(link);
  });
  host.append(section);

  const links = [...section.querySelectorAll('a[data-outline-target]')];
  const setCurrent = id => {
    for (const link of links) {
      if (link.dataset.outlineTarget === id) {
        link.classList.add('active');
        link.setAttribute('aria-current', 'location');
      } else {
        link.classList.remove('active');
        link.removeAttribute('aria-current');
      }
    }
  };
  const updateCurrent = () => {
    const passed = headings.filter(heading => heading.getBoundingClientRect().top <= 150);
    setCurrent((passed.at(-1) || headings[0]).id);
  };
  let scrollFrame = 0;
  window.addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      updateCurrent();
    });
  }, { passive: true });
  window.addEventListener('resize', updateCurrent, { passive: true });
  updateCurrent();
}

function setupCodeCopy() {
  for (const pre of document.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const toolbar = pre.parentElement?.querySelector(':scope > [data-copy-toolbar]');
    const text = (code ?? pre).textContent;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code';
    button.textContent = '复制';
    button.setAttribute('aria-label', '复制此代码块');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = '已复制';
      } catch {
        button.textContent = '请手动复制';
      }
      setTimeout(() => { button.textContent = '复制'; }, 1600);
    });
    (toolbar ?? pre).append(button);
  }
}

renderNavigation();
setupOutline();
setupMenu();
setupTheme();
setupCodeCopy();
