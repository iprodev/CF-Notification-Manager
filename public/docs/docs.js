// Fills in the real base URL and adds copy buttons to code blocks.
(function () {
  var origin = window.location.origin;
  var walker = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT);
  var node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue.indexOf('{BASE_URL}') !== -1) node.nodeValue = node.nodeValue.split('{BASE_URL}').join(origin);
  }
  document.querySelectorAll('pre').forEach(function (pre) {
    if (!navigator.clipboard) return;
    var button = document.createElement('button');
    button.className = 'copy';
    button.type = 'button';
    button.textContent = 'Copy';
    button.addEventListener('click', function () {
      navigator.clipboard.writeText(pre.querySelector('code').innerText).then(function () {
        button.textContent = 'Copied';
        setTimeout(function () { button.textContent = 'Copy'; }, 1500);
      });
    });
    pre.appendChild(button);
  });
})();
