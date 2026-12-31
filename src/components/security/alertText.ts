/**
 * A security alert behind the bell (server/auth/securityAlerts.ts), in English like the same alert on Telegram and by
 * email, whatever the site language is. null = unknown: show the server's text.
 */
export function alertText(alert: string, vars: string[]): { title: string; body: string } | null {
  const notYou = 'If this was not you, contact support now.';
  const closed = 'Withdrawals and sends are closed for 24 hours.';
  switch (alert) {
    case 'pin_on':
      return { title: 'PIN created', body: notYou };
    case 'pin_changed':
      return { title: 'PIN changed', body: notYou };
    case 'pin_reset':
      return { title: 'Forgotten PIN replaced', body: `${closed} ${notYou}` };
    case 'pin_removed':
      return { title: 'Support removed your PIN', body: `${closed} ${notYou}` };
    case 'totp_on':
      return { title: 'Authenticator turned on', body: notYou };
    case 'totp_off':
      return { title: 'Authenticator turned off', body: notYou };
    case 'totp_reset':
      return { title: 'Support removed your authenticator', body: `${closed} ${notYou}` };
    case 'wallet_new': {
      const [network, address] = vars;
      return {
        title: 'New wallet linked',
        body: `Wallet ${address} (${network}) was linked to your account. Withdrawals to it wait 24 hours. If this was not you, unlink it in your profile.`,
      };
    }
    case 'withdrawal_held': {
      const [amount, asset, to, at] = vars;
      const when = new Date(at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
      return { title: 'Withdrawal waiting', body: `The withdrawal of ${amount} ${asset} to ${to} is not paid before ${when}. If this was not you, cancel it in your wallet.` };
    }
    case 'card_ready':
      return { title: 'Your virtual card is ready', body: `See your $${vars[0]} card in Wallet.` };
    case 'card_funded':
      return { title: 'Card topped up', body: `$${vars[0]} was added to your virtual card.` };
    case 'card_refused':
      return { title: 'Card order not completed', body: `${vars[0]} USDT is back in your balance. Reason: ${vars[1]}` };
    case 'task_paid':
      return { title: 'Task accepted', body: `${vars[1]} was added to your account for "${vars[0]}".` };
    case 'task_refused':
      return { title: 'Task not accepted', body: `"${vars[0]}" was not accepted.${vars[1] ? ` Reason: ${vars[1]}` : ''} You can try it again.` };
    case 'gift_ended':
    case 'gift_stopped':
      return {
        title: alert === 'gift_ended' ? 'Your Leema Gift has ended' : 'Your Leema Gift was stopped by Sepex',
        body: `"${vars[0]}": ${vars[1]} of ${vars[2]} people opened it. ${vars[3]} is back in your balance.`,
      };
    default:
      return null;
  }
}
