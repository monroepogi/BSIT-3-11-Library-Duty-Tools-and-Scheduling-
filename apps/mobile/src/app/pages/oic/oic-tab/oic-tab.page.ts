import { Component, inject } from '@angular/core';
import {
  IonIcon,
  IonLabel,
  IonTabBar,
  IonTabButton,
  IonTabs,
  NavController,
} from '@ionic/angular';

@Component({
  selector: 'app-oic-tab',
  templateUrl: './oic-tab.page.html',
  standalone: true,
  imports: [IonTabs, IonTabBar, IonTabButton, IonIcon, IonLabel],
})
export class OicTabPage {
  private readonly nav = inject(NavController);

  openScanner(): void {
    void this.nav.navigateForward('/scan');
  }
}
