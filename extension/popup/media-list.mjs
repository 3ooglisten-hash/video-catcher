// Reconciles the media card list in place so polling does not steal focus or
// rebuild controls that are still in use.
export class MediaList {
  constructor(container, createCard) {
    this.container = container;
    this.createCard = createCard;
    this.cards = new Map();
  }

  render(items) {
    const scroll = document.scrollingElement?.scrollTop || 0;
    const ids = new Set(items.map(item => item.id));

    for (const [id, node] of this.cards) {
      if (!ids.has(id)) {
        node.remove();
        this.cards.delete(id);
      }
    }

    for (const [index, item] of items.entries()) {
      let node = this.cards.get(item.id);
      if (!node) {
        node = this.createCard(item, index);
        this.cards.set(item.id, node);
        this.container.append(node);
      } else {
        node.update(item, index);
      }
    }

    // Existing nodes, focused controls and in-flight actions survive polling.
    if (!this.container.contains(document.activeElement)) {
      for (const [index, item] of items.entries()) {
        const node = this.cards.get(item.id);
        if (this.container.children[index] !== node) {
          this.container.insertBefore(node, this.container.children[index] || null);
        }
      }
    }

    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  }
}
