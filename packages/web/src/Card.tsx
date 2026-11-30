import type { Card } from './view';

const SUIT_CHAR: Record<string, string> = { S: '♠', H: '♥', C: '♣', D: '♦' };
const RED = new Set(['H', 'D']);

export function isRed(c: Card): boolean {
  return RED.has(c.s);
}

export function cardKey(c: Card, i: number): string {
  return `${c.s}${c.r}-${i}`;
}

/** 单张牌。back=true 画背面（庄家暗牌）。 */
export function PlayingCard({
  card,
  back = false,
  small = false,
  delay = 0,
}: {
  card?: Card;
  back?: boolean;
  small?: boolean;
  delay?: number;
}) {
  const cls = ['pcard'];
  if (small) cls.push('pcard-small');
  if (back) cls.push('back');
  else if (card && isRed(card)) cls.push('red');
  const style = delay ? { animationDelay: `${delay}ms` } : undefined;

  if (back || !card) {
    return <div className={cls.join(' ')} style={style} aria-hidden />;
  }
  return (
    <div className={cls.join(' ')} style={style} role="img" aria-label={`${card.r}${SUIT_CHAR[card.s]}`}>
      <span className="pcard-t">{card.r}</span>
      <span className="pcard-s">{SUIT_CHAR[card.s]}</span>
    </div>
  );
}

/** 一手牌，带层叠偏移与逐张入场动画。 */
export function CardRow({
  cards,
  small = false,
  hole = false,
}: {
  cards: Card[];
  small?: boolean;
  /** 最后一张画背面（庄家暗牌未翻时） */
  hole?: boolean;
}) {
  return (
    <div className="hand-cards">
      {cards.map((c, i) => (
        <PlayingCard key={cardKey(c, i)} card={c} small={small} delay={i * 45} />
      ))}
      {hole && <PlayingCard back small={small} delay={cards.length * 45} />}
    </div>
  );
}
